import { ApiPropertyOptional } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import { IsIn, IsInt, IsOptional, Max, Min } from "class-validator";
import { DEFAULT_PAGE, MIN_PAGE, SHORT_LIST_DEFAULT_LIMIT, MIN_LIMIT, MAX_LIMIT } from '../../../common/constants/pagination.constants';
import { SORT_ORDER_VALUES, SORT_ORDER, SortOrder } from '../../../common/constants/sort.constants';
import { SearchTerm } from '../../../common/dto/search-term.decorator';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';
import { RequestedScope } from '../../../common/dto/requested-scope.decorator';
import type { RbacScope } from '../../../common/constants/rbac-scope.constants';

/**
 * The fields the Users list can be sorted by (`sortBy`) → what each sorts on. The list's query contract: anything else is a 400.
 * `roles` sorts on the user's PRIMARY role name, which the list query selects under that alias.
 */
export const USER_SORT_COLUMNS = {
  fullName: "user.firstName",
  email: "user.email",
  mobile: "user.mobile",
  active: "user.active",
  employeeCode: "user.employeeCode",
  createdAt: "user.createdAt",
  roles: "primary_role_name",
} as const;

/**
 * What a Users `search` word is looked for in, besides the names of the user's roles (an EXISTS subquery in the service). The name leg is the name as it is DISPLAYED —
 * "First Last", or "First Middle Last" when there is a middle name: CONCAT_WS skips a NULL part and NULLIF(TRIM(..), '') turns a blank one into NULL.
 */
export const USER_SEARCH_COLUMNS = [
  "CONCAT_WS(' ', NULLIF(TRIM(user.firstName), ''), NULLIF(TRIM(user.middleName), ''), NULLIF(TRIM(user.lastName), ''))",
  "user.email",
  "user.mobile",
] as const;

// Own DTO (same pattern as RoleQueryDto) rather than the shared PaginationQueryDto's separate
// search.fullName/search.email/search.mobile/search.role fields — the Users list page now has ONE
// search box (matching Role Management's own single-search layout) that must match a name, email,
// mobile number OR role name, not four independent AND'd filters.
export class UserQueryDto {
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

  @SearchTerm("Matches against full name, email, mobile number, or role name. Every word must match one of them.")
  search?: string;

  @RequestedScope()
  scope?: RbacScope;

  @ApiPropertyOptional({ enum: ["active", "inactive"], description: "Only active or only inactive users" })
  @IsOptional()
  @IsIn(["active", "inactive"])
  status?: "active" | "inactive";

  @ApiPropertyOptional({ description: "Only users who currently hold this role" })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  roleId?: number;

  @SortableBy(USER_SORT_COLUMNS)
  sortBy?: string;

  @ApiPropertyOptional({ enum: SORT_ORDER_VALUES, default: SORT_ORDER.DESC })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === "string" ? value.toUpperCase() : value))
  @IsIn(SORT_ORDER_VALUES)
  sortOrder: SortOrder = SORT_ORDER.DESC;
}
