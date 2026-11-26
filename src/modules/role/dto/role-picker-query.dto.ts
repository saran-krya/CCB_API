import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { SearchTerm } from '../../../common/dto/search-term.decorator';
import { DEFAULT_PAGE, MIN_PAGE, MIN_LIMIT, MAX_LIMIT } from '../../../common/constants/pagination.constants';
import { SORT_ORDER_VALUES, SORT_ORDER, SortOrder } from '../../../common/constants/sort.constants';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';
import { RequestedScope } from '../../../common/dto/requested-scope.decorator';
import type { RbacScope } from '../../../common/constants/rbac-scope.constants';

export const ROLE_PICKER_SORT_COLUMNS = ['name', 'type', 'users'] as const;
export type RolePickerSortColumn = (typeof ROLE_PICKER_SORT_COLUMNS)[number];

/** What each picker sort field sorts on (the user count is a correlated subquery the list selects under this alias). */
export const ROLE_PICKER_SORT_EXPRESSIONS = {
  name: 'role.roleName',
  type: 'userCategory.label',
  users: 'assigned_user_count',
} as const satisfies Record<RolePickerSortColumn, string>;

/** Query for the Roles picker on Create / Edit User (GET /roles/picker). */
export class RolePickerQueryDto {
  @ApiPropertyOptional({ default: DEFAULT_PAGE, minimum: MIN_PAGE })
  @Type(() => Number)
  @IsInt()
  @Min(MIN_PAGE)
  @IsOptional()
  page = DEFAULT_PAGE;

  @ApiPropertyOptional({ default: 5, minimum: MIN_LIMIT, maximum: MAX_LIMIT })
  @Type(() => Number)
  @IsInt()
  @Min(MIN_LIMIT)
  @Max(MAX_LIMIT)
  @IsOptional()
  limit = 5;

  @SearchTerm('Matches the role name, its description or its user category. Every word must match one of them.')
  search?: string;

  @RequestedScope()
  scope?: RbacScope;

  @ApiPropertyOptional({ description: 'Only roles of this user category' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  userCategoryId?: number;

  @SortableBy(ROLE_PICKER_SORT_COLUMNS, { default: 'name' })
  sortBy: RolePickerSortColumn = 'name';

  @ApiPropertyOptional({ enum: SORT_ORDER_VALUES, default: SORT_ORDER.ASC })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.toUpperCase() : value))
  @IsIn(SORT_ORDER_VALUES)
  sortOrder: SortOrder = SORT_ORDER.ASC;
}
