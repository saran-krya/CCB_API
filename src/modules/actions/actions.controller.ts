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
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { ActionsService } from './actions.service';

import {
  CreateActionDto,
  UpdateActionDto,
} from './dto/create-action.dto';

@ApiBearerAuth()
@ApiTags('Actions')
// The permission catalogue's action rows: the PLATFORM's (docs/PLATFORM_RBAC.md) — reading needs PLATFORM_CONFIG_VIEW, every write PLATFORM_CONFIG_MANAGE; only a platform role can hold either.
@Permission(ACTION_CODES.PLATFORM_CONFIG_MANAGE)
@RouteScope(ROUTE_SCOPE.SYSTEM)
@Controller({
  path: 'actions',
  version: '1',
})
export class ActionsController {
  constructor(
    private readonly actionsService: ActionsService,
  ) {}

  @Post()
  create(
    @Body() dto: CreateActionDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.actionsService.create(dto, user?.sub);
  }

  @Get()
  @Permission(ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE)
  findAll(
  ) {
    return this.actionsService.findAll();
  }

  @Get(':id')
  @Permission(ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE)
  findOne(
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.actionsService.findOne(id);
  }

  @Patch(':id')
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateActionDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.actionsService.update(
      id,
      dto,
      user?.sub,
    );
  }

  @Delete(':id')
  remove(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.actionsService.remove(id, user?.sub);
  }
}