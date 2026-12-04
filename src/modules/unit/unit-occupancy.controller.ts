import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { Actor } from '../../common/security/actor';
import { ConfirmOccupancyDto, UnitOccupancyEventDto } from './dto/unit-occupancy.dto';
import { UnitOccupancyService } from './unit-occupancy.service';

/**
 * Confirmed move-in / move-out of a unit — the only way a unit's occupancy becomes Occupied or Vacant (see UnitOccupancyService). Not part of the closed master-data routes: occupancy is CCB's own operational
 * fact, never the source's. Each action has its own delegable permission; a caller without it is refused before anything is read.
 */
@ApiBearerAuth()
@ApiTags('Unit occupancy')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'units', version: '1' })
export class UnitOccupancyController {
  constructor(private readonly occupancy: UnitOccupancyService) {}

  private actorOf(user?: AuthenticatedUser): Actor {
    // These routes always have a signed-in user (the permission guard refuses an anonymous call); the system actor is never a person who can confirm a move.
    return { kind: 'user', id: user?.sub ?? 0, roleNames: user?.roleNames ?? (user?.roleName ? [user.roleName] : []) };
  }

  @Post(':id/occupancy/move-in')
  @HttpCode(HttpStatus.CREATED)
  @Permission(ACTION_CODES.UNIT_MOVE_IN)
  @ApiOperation({ summary: 'Confirm a move-in: the unit becomes Occupied. Requires the explicit confirmation and the date; a linked customer may be named.' })
  @ApiOkResponse({ type: UnitOccupancyEventDto })
  @ApiParam({ name: 'id', type: Number })
  moveIn(@Param('id', ParseIntPipe) id: number, @Body() dto: ConfirmOccupancyDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.occupancy.moveIn(id, dto, this.actorOf(user));
  }

  @Post(':id/occupancy/move-out')
  @HttpCode(HttpStatus.CREATED)
  @Permission(ACTION_CODES.UNIT_MOVE_OUT)
  @ApiOperation({ summary: 'Confirm a move-out: the unit becomes Vacant. Requires the explicit confirmation and the date.' })
  @ApiOkResponse({ type: UnitOccupancyEventDto })
  @ApiParam({ name: 'id', type: Number })
  moveOut(@Param('id', ParseIntPipe) id: number, @Body() dto: ConfirmOccupancyDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.occupancy.moveOut(id, dto, this.actorOf(user));
  }

  @Get(':id/occupancy/history')
  @Permission(ACTION_CODES.VIEW_UNIT)
  @ApiOperation({ summary: 'The confirmed move-ins and move-outs of a unit, newest first.' })
  @ApiOkResponse({ type: UnitOccupancyEventDto, isArray: true })
  @ApiParam({ name: 'id', type: Number })
  history(@Param('id', ParseIntPipe) id: number) {
    return this.occupancy.history(id);
  }
}
