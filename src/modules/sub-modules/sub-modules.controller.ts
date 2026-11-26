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
import { SubModulesService } from './sub-modules.service';
import {
  CreateSubModuleDto,
  UpdateSubModuleDto,
} from './dto/create-sub-module.dto';

@ApiBearerAuth()
@ApiTags('Sub Modules')
// The sub-module catalogue (part of the menu structure): the PLATFORM's (docs/PLATFORM_RBAC.md) — reading needs PLATFORM_CONFIG_VIEW, every write PLATFORM_CONFIG_MANAGE.
@Permission(ACTION_CODES.PLATFORM_CONFIG_MANAGE)
@RouteScope(ROUTE_SCOPE.SYSTEM)
@Controller({
  path: 'sub-modules',
  version: '1',
})
export class SubModulesController {
  constructor(
    private readonly subModulesService: SubModulesService,
  ) {}

  @Post()
  create(
    @Body() dto: CreateSubModuleDto,
  ) {
    return this.subModulesService.create(dto);
  }

  @Get()
  @Permission(ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE)
  findAll()
  {
    return this.subModulesService.findAll();
  }

  @Get(':id')
  @Permission(ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE)
  findOne(
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.subModulesService.findOne(id);
  }

  @Patch(':id')
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateSubModuleDto,
  ) {
    return this.subModulesService.update(
      id,
      dto,
    );
  }

  @Delete(':id')
  remove(
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.subModulesService.remove(id);
  }
}