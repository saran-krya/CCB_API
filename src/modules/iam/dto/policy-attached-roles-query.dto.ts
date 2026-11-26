import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { SearchTerm } from '../../../common/dto/search-term.decorator';
import { DEFAULT_PAGE, MIN_PAGE, SHORT_LIST_DEFAULT_LIMIT, MIN_LIMIT, MAX_LIMIT } from '../../../common/constants/pagination.constants';
import { SORT_ORDER_VALUES, SORT_ORDER, SortOrder } from '../../../common/constants/sort.constants';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';

export const POLICY_ATTACHED_ROLE_SORT_COLUMNS = ['roleName', 'userCategory'] as const;
export type PolicyAttachedRoleSortColumn = (typeof POLICY_ATTACHED_ROLE_SORT_COLUMNS)[number];

/** What each sort field of a policy's role list sorts on. */
export const POLICY_ATTACHED_ROLE_SORT_EXPRESSIONS = {
  roleName: 'role.roleName',
  userCategory: 'userCategory.label',
} as const satisfies Record<PolicyAttachedRoleSortColumn, string>;

/** Query for the roles one policy is attached to (GET /iam/policies/:id/roles/list) and, identically, the roles it is
 *  not attached to (GET /iam/policies/:id/roles/available/list). */
export class PolicyAttachedRolesQueryDto {
  @ApiPropertyOptional({ default: DEFAULT_PAGE, minimum: MIN_PAGE })
  @Type(() => Number)
  @IsInt()
  @Min(MIN_PAGE)
  @IsOptional()
  page = DEFAULT_PAGE;

  @ApiPropertyOptional({ default: SHORT_LIST_DEFAULT_LIMIT, minimum: MIN_LIMIT, maximum: MAX_LIMIT })
  @Type(() => Number)
  @IsInt()
  @Min(MIN_LIMIT)
  @Max(MAX_LIMIT)
  @IsOptional()
  limit = SHORT_LIST_DEFAULT_LIMIT;

  @SearchTerm('Matches the role name. Every word must appear in it.')
  search?: string;

  @ApiPropertyOptional({ description: 'Only roles of this user category' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  userCategoryId?: number;

  @SortableBy(POLICY_ATTACHED_ROLE_SORT_COLUMNS, { default: 'roleName' })
  sortBy: PolicyAttachedRoleSortColumn = 'roleName';

  @ApiPropertyOptional({ enum: SORT_ORDER_VALUES, default: SORT_ORDER.ASC })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.toUpperCase() : value))
  @IsIn(SORT_ORDER_VALUES)
  sortOrder: SortOrder = SORT_ORDER.ASC;
}
