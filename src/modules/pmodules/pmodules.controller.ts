import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import {
  Body,
  Controller,
  Delete,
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

import { Permission } from '../../common/decorators/permission.decorator';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';

import { PModulesService } from './pmodules.service';
import { ModuleCatalogQueryDto } from './dto/module-catalog.dto';

import {
  CreatePModuleDto,
  UpdatePModuleDto,
} from './dto/create-pmodule.dto';

@ApiBearerAuth()
@ApiTags('Permission Modules')
// The module catalogue (the menu structure): the PLATFORM's (docs/PLATFORM_RBAC.md) — reading needs PLATFORM_CONFIG_VIEW, every write PLATFORM_CONFIG_MANAGE; only a platform role can hold either.
@Permission(ACTION_CODES.PLATFORM_CONFIG_MANAGE)
@RouteScope(ROUTE_SCOPE.SYSTEM)
@Controller({
  path: 'pmodules',
  version: '1',
})
export class PModulesController {
  constructor(
    private readonly pModulesService: PModulesService,
  ) {}

  @Post()
  create(
    @Body() dto: CreatePModuleDto,
  ) {
    return this.pModulesService.create(dto);
  }

  // Declared before `:id` so "catalog" is never parsed as a module id.
  @Get('catalog')
  @Permission(ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE)
  getCatalog(
    @Query() query: ModuleCatalogQueryDto,
  ) {
    return this.pModulesService.getCatalog(query);
  }

  @Get()
  @Permission(ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE)
  findAll(
  ) {
    return this.pModulesService.findAll();
  }

  @Get(':id')
  @Permission(ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE)
  findOne(
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.pModulesService.findOne(id);
  }

  @Patch(':id')
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdatePModuleDto,
  ) {
    return this.pModulesService.update(
      id,
      dto,
    );
  }

  @Delete(':id')
  remove(
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.pModulesService.remove(id);
  }
}