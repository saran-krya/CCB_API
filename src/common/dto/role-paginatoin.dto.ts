import { ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import {
  IsIn,
  IsInt,
  IsOptional,
  Matches,
  Max,
  Min,
} from "class-validator";
import { SearchTerm } from "./search-term.decorator";
import { DEFAULT_PAGE, MIN_PAGE, DEFAULT_LIMIT, MIN_LIMIT, MAX_LIMIT } from '../constants/pagination.constants';
import { SORT_ORDER_VALUES, SORT_ORDER, SortOrder } from '../constants/sort.constants';
import { SortableBy } from './sortable-by.decorator';
import { RequestedScope } from './requested-scope.decorator';
import type { RbacScope } from '../constants/rbac-scope.constants';

export const ROLE_LIST_SORT_COLUMNS = [
  "roleName",
  "userCategory",
  "assignedUserCount",
  "policyCount",
  "createdAt",
] as const;
export type RoleListSortColumn = (typeof ROLE_LIST_SORT_COLUMNS)[number];

/** What each Roles list sort field sorts on (the two counts are correlated subqueries the list selects under these aliases). */
export const ROLE_LIST_SORT_EXPRESSIONS = {
  roleName: "role.roleName",
  userCategory: "userCategory.label",
  assignedUserCount: "assigned_user_count",
  policyCount: "policy_count",
  createdAt: "role.createdAt",
} as const satisfies Record<RoleListSortColumn, string>;

/** What the Roles `search` looks in (also the Roles picker's) — every word must match one of these. */
export const ROLE_SEARCH_COLUMNS = ["role.roleName", "role.roleDescription", "userCategory.label"] as const;

export class RoleQueryDto {
  @ApiPropertyOptional({
    default: DEFAULT_PAGE,
    minimum: MIN_PAGE,
  })
  @Type(() => Number)
  @IsInt()
  @Min(MIN_PAGE)
  @IsOptional()
  page = DEFAULT_PAGE;

  @ApiPropertyOptional({
    default: DEFAULT_LIMIT,
    minimum: MIN_LIMIT,
    maximum: MAX_LIMIT,
  })
  @Type(() => Number)
  @IsInt()
  @Min(MIN_LIMIT)
  @Max(MAX_LIMIT)
  @IsOptional()
  limit = DEFAULT_LIMIT;

  @SearchTerm("Matches the role name, its description or its user category. Every word must match one of them.")
  search?: string;

  @RequestedScope()
  scope?: RbacScope;

  @ApiPropertyOptional({
    description: "Filter by user category ID",
    minimum: 1,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  userCategoryId?: number;

  @ApiPropertyOptional({
    description: "Only roles created on this date (YYYY-MM-DD)",
    example: "2026-06-25",
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: "createdAt must be a date in YYYY-MM-DD format" })
  createdAt?: string;

  @SortableBy(ROLE_LIST_SORT_COLUMNS, { default: "createdAt" })
  sortBy?: RoleListSortColumn;

  @ApiPropertyOptional({
    enum: SORT_ORDER_VALUES,
    default: SORT_ORDER.DESC,
  })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === "string" ? value.toUpperCase() : value))
  @IsIn(SORT_ORDER_VALUES)
  sortOrder: SortOrder = SORT_ORDER.DESC;
}
