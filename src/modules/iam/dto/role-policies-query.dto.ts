import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { SearchTerm } from '../../../common/dto/search-term.decorator';
import { DEFAULT_PAGE, MIN_PAGE, SHORT_LIST_DEFAULT_LIMIT, MIN_LIMIT, MAX_LIMIT } from '../../../common/constants/pagination.constants';
import { SORT_ORDER_VALUES, SORT_ORDER, SortOrder } from '../../../common/constants/sort.constants';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';

/** `inline` is the role's own inline policies (administrator viewers only); `system` / `custom` are the attached shared policies. */
export const ROLE_POLICY_TYPES = ['system', 'custom', 'inline'] as const;
export type RolePolicyType = (typeof ROLE_POLICY_TYPES)[number];

export const ROLE_POLICY_SORT_COLUMNS = ['name', 'type', 'attachedEntities'] as const;
export type RolePolicySortColumn = (typeof ROLE_POLICY_SORT_COLUMNS)[number];

/** What each sort field of a role's policies list sorts on (`attachedEntities` is a correlated subquery the list selects under that alias). */
export const ROLE_POLICY_SORT_EXPRESSIONS = {
  name: 'policy.name',
  type: 'policy.isSystem',
  attachedEntities: 'attached_entities',
} as const satisfies Record<RolePolicySortColumn, string>;

/** Query for what grants one role its permissions — its attached policies and, for an administrator viewer, its own inline policies (GET /roles/:roleId/policies/list). */
export class RolePoliciesQueryDto {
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

  @SearchTerm('Matches the policy name or description (an inline policy: the same). Every word must match one of them.')
  search?: string;

  @ApiPropertyOptional({ enum: ROLE_POLICY_TYPES, description: 'System, custom or inline only' })
  @IsOptional()
  @IsIn(ROLE_POLICY_TYPES)
  type?: RolePolicyType;

  @SortableBy(ROLE_POLICY_SORT_COLUMNS, { default: 'name' })
  sortBy: RolePolicySortColumn = 'name';

  @ApiPropertyOptional({ enum: SORT_ORDER_VALUES, default: SORT_ORDER.ASC })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.toUpperCase() : value))
  @IsIn(SORT_ORDER_VALUES)
  sortOrder: SortOrder = SORT_ORDER.ASC;
}
