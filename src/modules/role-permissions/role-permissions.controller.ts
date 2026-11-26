import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiTags,
} from '@nestjs/swagger';
import { ROLES } from '../../common/constants/global';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { RolePermissionsService } from './role-permissions.service';
import {
  CreateRolePermissionDto
} from './dto/create-role-permission.dto';
import { SaveRoleWithPermissionsDto } from './dto/save-role-with-permissions.dto';

@ApiBearerAuth()
@ApiTags('Role Permissions')
// The role / permission editor of the BUSINESS: its roles and what they may do belong to the BUSINESS_ADMIN, which holds every business permission and so can hand out nothing
// beyond the business (a platform permission can be listed by no policy, no role and no account but SUPER_ADMIN's) — and to the SUPER_ADMIN in its Business Administration (the one
// cross-scope identity). A SYSTEM_ADMIN (or any other platform-only role) has no business roles to edit — it gets 403.
// The platform roles themselves are not found through this editor by anyone (RolePermissionsService.assertNotPlatformRole).
@Roles(ROLES.BUSINESS_ADMIN, ROLES.SUPER_ADMIN)
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({
  path: 'role-permissions',
  version: '1',
})
export class RolePermissionsController {
  constructor(
    private readonly rolePermissionsService: RolePermissionsService,
  ) {}

  @Post()
  create(
    @Body() dto: CreateRolePermissionDto,
  ) {
    return this.rolePermissionsService.create(dto);
  }

  @Get("tree")
  getPermissionTree() {
    // The editor's tree: without the platform pages and permissions (they are SUPER_ADMIN's alone).
    return this.rolePermissionsService.getPermissionTree(undefined, { forEditing: true });
  }

  @Get("role/:roleId")
  getRolePermissionByRoleId(
    @Param("roleId", ParseIntPipe) roleId: number,
  ) {
    return this.rolePermissionsService.getPermissionTree(
      Number(roleId),
      { forEditing: true },
    );
  }

  @Post("save")
  savePermissions(
    @Body()
    dto: SaveRoleWithPermissionsDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.rolePermissionsService.savePermissions(
      dto,
      user?.sub,
    );
  }

  @Patch("role/:roleId")
  updateRolePermissions(
    @Param("roleId", ParseIntPipe) roleId: number,
    @Body()
    dto: SaveRoleWithPermissionsDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.rolePermissionsService.updateRolePermissions(
      Number(roleId),
      dto,
      user?.sub,
    );
  }

  @Get("user")
  getUserPermissions(
    @Query("roleId") roleId: number,
  ) {
    return this.rolePermissionsService.getUserPermissions(
      Number(roleId),
    );
  }

  @Get("all-menus")
  getAllMenus() {
    return this.rolePermissionsService.getAllMenus();
  }
}