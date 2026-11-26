import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { actorFrom } from '../../common/security/actor';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CreateRoleDto, UpdateRoleDto } from './dto/create-role.dto';
import { RolePickerQueryDto } from './dto/role-picker-query.dto';
import { RoleService } from './role.service';
import { RoleQueryDto } from '@app/common/dto/role-paginatoin.dto';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';

// Spelled out (not destructured) so each code is referenced as `ACTION_CODES.<CODE>` in runtime code (permission-codes-retirement.spec).
const CREATE_ROLE = ACTION_CODES.CREATE_ROLE;
const VIEW_ROLE = ACTION_CODES.VIEW_ROLE;
const EDIT_ROLE = ACTION_CODES.EDIT_ROLE;
const DELETE_ROLE = ACTION_CODES.DELETE_ROLE;
const CREATE_USER = ACTION_CODES.CREATE_USER;
const EDIT_USER = ACTION_CODES.EDIT_USER;
const PLATFORM_ADMIN_CREATE = ACTION_CODES.PLATFORM_ADMIN_CREATE;
const PLATFORM_ADMIN_EDIT = ACTION_CODES.PLATFORM_ADMIN_EDIT;

/**
 * The roles of BOTH administration areas behind one set of routes (docs/PLATFORM_RBAC.md), guarded by ONE set of common ROLE permissions (there is no platform twin). The code says whether the
 * caller may use these routes; the SERVICE decides which roles they reach by the scope of the signed-in user: a System administrator (SYSTEM_ADMIN, any other platform role) lists, reads,
 * creates, edits and deletes System roles only; a Business administrator (and every business role) Business roles only — a role of the other scope is not in a list and is a 404 on a read or a
 * write. The SUPER_ADMIN, the one cross-scope identity — authorised by its fixed, protected role, never by a managed policy — works in the scope a list or a create names with
 * `?scope=system|business` (System when it names none) and reaches a single role of either scope by its id (its own role is its identity, not a role IAM manages: nobody is listed it). What a role
 * may HOLD stays confined to its own scope as well: a System role can hold no business permission and a Business role no platform one. SUPER_ADMIN, SYSTEM_ADMIN and BUSINESS_ADMIN are predefined:
 * never created, renamed, re-scoped or deleted here.
 */
@ApiBearerAuth()
@ApiTags('Roles')
@RouteScope(ROUTE_SCOPE.SHARED)
@Controller({ path: 'roles', version: '1' })
export class RoleController {
  constructor(private readonly roles: RoleService) { }

  @Post()
  @Permission(CREATE_ROLE)
  create(@Body() dto: CreateRoleDto, @CurrentUser() user: AuthenticatedUser) {
    // The role is born in the WORKING scope of the signed-in user: a System administrator creates a System role, a Business administrator a Business role, the SUPER_ADMIN the scope it names (`?scope=`).
    return this.roles.create(dto, user?.sub, actorFrom(user));
  }

  @Get()
  @Permission(VIEW_ROLE)
  findAll(
    @Query() query: RoleQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    // The viewer's WORKING scope decides which roles are listed: a System administrator sees the System roles, a business viewer the Business roles, the SUPER_ADMIN the scope it names.
    return this.roles.RoleLists(query, actorFrom(user));
  }

  @Get('dropdown')
  @Permission(VIEW_ROLE, CREATE_USER, EDIT_USER, PLATFORM_ADMIN_CREATE, PLATFORM_ADMIN_EDIT)
  getRoleDropdown(
    @CurrentUser() user: AuthenticatedUser,
    @Query('userCategoryId')
    userCategoryId?: string,
  ) {
    return this.roles.getRoleDropdown(
      userCategoryId ? Number(userCategoryId) : undefined,
      actorFrom(user),
    );
  }
  // Same guard as `dropdown` (reachable from Create / Edit User), declared above `:id` so it never shadows.
  @Get('picker')
  @Permission(VIEW_ROLE, CREATE_USER, EDIT_USER, PLATFORM_ADMIN_CREATE, PLATFORM_ADMIN_EDIT)
  getRolePicker(@Query() query: RolePickerQueryDto, @CurrentUser() user: AuthenticatedUser) {
    return this.roles.getRolePicker(query, actorFrom(user));
  }

  @Get("filter")
  @Permission(VIEW_ROLE, CREATE_USER, EDIT_USER, PLATFORM_ADMIN_CREATE, PLATFORM_ADMIN_EDIT)
  getRoleFilter(@CurrentUser() user: AuthenticatedUser) {
    return this.roles.getRoleFilter(actorFrom(user));
  }

  @Get("metaFilters")
  @Permission(VIEW_ROLE, CREATE_USER, EDIT_USER, PLATFORM_ADMIN_CREATE, PLATFORM_ADMIN_EDIT)
  getFilterMetadata() {
    return this.roles.getFilterMetadata();
  }

  @Get(':id')
  @Permission(VIEW_ROLE)
  findOne(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    return this.roles.findOneVisibleTo(id, actorFrom(user));
  }

  // Backs the Role Detail page specifically — assigned-user count + updatedAt, neither of which
  // plain findOne() above needs for its other two callers (see RoleService.findOneWithDetails'
  // own doc comment). Nested under the numeric id (`:id/details`), not a bare `:id`, so it can't
  // collide with `dropdown`/`filter`/`metaFilters` above and never shadows the plain findOne route.
  @Get(':id/details')
  @Permission(VIEW_ROLE)
  findOneWithDetails(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    return this.roles.findOneWithDetails(id, actorFrom(user));
  }

  @Patch(':id')
  @Permission(EDIT_ROLE)
  update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateRoleDto, @CurrentUser() user: AuthenticatedUser) {
    return this.roles.update(id, dto, actorFrom(user));
  }

  @Delete(':id')
  @Permission(DELETE_ROLE)
  remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser) {
    return this.roles.remove(id, user?.sub, actorFrom(user));
  }
}
