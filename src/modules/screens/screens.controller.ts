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

import {
  CreateScreenDto,
  UpdateScreenDto,
} from './dto/create-screen.dto';
import { ScreensService } from './screens.service';

@ApiBearerAuth()
@ApiTags('Screens')
// The screen catalogue (part of the menu structure): the PLATFORM's (docs/PLATFORM_RBAC.md) — reading needs PLATFORM_CONFIG_VIEW, every write PLATFORM_CONFIG_MANAGE.
@Permission(ACTION_CODES.PLATFORM_CONFIG_MANAGE)
@RouteScope(ROUTE_SCOPE.SYSTEM)
@Controller({
  path: 'screens',
  version: '1',
})
export class ScreensController {
  constructor(
    private readonly screensService: ScreensService,
  ) { }

  @Post()
  create(
    @Body() dto: CreateScreenDto,
  ) {
    return this.screensService.create(dto);
  }

  @Get()
  @Permission(ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE)
  findAll() {
    return this.screensService.findAll();
  }

  @Get(':id')
  @Permission(ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE)
  findOne(
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.screensService.findOne(id);
  }

  @Patch(':id')
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateScreenDto,
  ) {
    return this.screensService.update(
      id,
      dto,
    );
  }

  @Delete(':id')
  remove(
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.screensService.remove(id);
  }
}