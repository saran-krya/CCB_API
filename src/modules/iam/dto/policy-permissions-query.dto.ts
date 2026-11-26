import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { SearchTerm } from '../../../common/dto/search-term.decorator';
import { DEFAULT_PAGE, MIN_PAGE, SHORT_LIST_DEFAULT_LIMIT, MIN_LIMIT, MAX_LIMIT } from '../../../common/constants/pagination.constants';
import { SORT_ORDER_VALUES, SORT_ORDER, SortOrder } from '../../../common/constants/sort.constants';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';

/** The columns of a policy's resources table (GET /iam/policies/:id/permissions/list). */
export const POLICY_PERMISSION_SORT_COLUMNS = ['resource', 'accessLevel', 'scope'] as const;
export type PolicyPermissionSortColumn = (typeof POLICY_PERMISSION_SORT_COLUMNS)[number];

/** The columns of one resource's actions table (GET /iam/policies/:id/permissions/:resourceId/actions/list). Every action has the same scope, so that is not one of them. */
export const POLICY_PERMISSION_ACTION_SORT_COLUMNS = ['action', 'code', 'accessLevel'] as const;
export type PolicyPermissionActionSortColumn = (typeof POLICY_PERMISSION_ACTION_SORT_COLUMNS)[number];

// Reads the raw query value: with implicit conversion on, `value` would already be Boolean("false") === true.
const toBoolean = ({ obj, key }: { obj: Record<string, unknown>; key: string }) => {
  const raw = obj[key];
  return raw === 'true' || raw === true ? true : raw === 'false' || raw === false ? false : raw;
};

/** Paging, search and ordering shared by the two policy permission lists. */
abstract class PolicyPermissionListQueryDto {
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

  @ApiPropertyOptional({ enum: SORT_ORDER_VALUES, default: SORT_ORDER.ASC })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.toUpperCase() : value))
  @IsIn(SORT_ORDER_VALUES)
  sortOrder: SortOrder = SORT_ORDER.ASC;
}

/** Query for the resources a policy covers (GET /iam/policies/:id/permissions/list). */
export class PolicyPermissionsQueryDto extends PolicyPermissionListQueryDto {
  @SearchTerm('Matches the resource name or code, or the code of an action the policy grants on it. Every word must match one of them.')
  search?: string;

  @ApiPropertyOptional({ default: false, description: 'Also list the resources of the catalogue this policy does NOT grant (each reads "None").' })
  @Transform(toBoolean)
  @IsBoolean()
  @IsOptional()
  includeRemaining = false;

  @SortableBy(POLICY_PERMISSION_SORT_COLUMNS, { default: 'resource' })
  sortBy: PolicyPermissionSortColumn = 'resource';
}

/** Query for the actions a policy grants on one resource (GET /iam/policies/:id/permissions/:resourceId/actions/list). */
export class PolicyPermissionActionsQueryDto extends PolicyPermissionListQueryDto {
  @SearchTerm('Matches the action name, its code or its access level. Every word must match one of them.')
  search?: string;

  @SortableBy(POLICY_PERMISSION_ACTION_SORT_COLUMNS, { default: 'action' })
  sortBy: PolicyPermissionActionSortColumn = 'action';
}
