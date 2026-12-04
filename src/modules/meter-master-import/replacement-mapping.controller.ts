import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { MapReplacementDto, NotRequiredReplacementDto, ReplacementMappingQueryDto } from './dto/replacement-mapping.dto';
import { ReplacementMappingService } from './replacement-mapping.service';

/**
 * The identifiers a meter replacement left to map: the NEW device's identifier at each reading source that knew the old one. Reading the list needs the reading-source view permission OR a
 * meter view permission (the Meter Lifecycle screen shows what a replacement still waits for); mapping a new device — a mapping decision like any other — needs
 * READING_SOURCE_METER_RESOLVE.
 */
@ApiBearerAuth()
@ApiTags('External Meter Import')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'meter-master/replacement-mappings', version: '1' })
export class ReplacementMappingController {
  constructor(private readonly replacements: ReplacementMappingService) {}

  @Get()
  @Permission(ACTION_CODES.READING_SOURCE_VIEW, ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW)
  @ApiOperation({ summary: 'Replacements and what they still need at each reading source (pending / mapped / not required) — filter by status, source or meter' })
  list(@Query() query: ReplacementMappingQueryDto) {
    return this.replacements.list(query);
  }

  @Get('pending-count')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW, ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW)
  @ApiOperation({ summary: 'How many replacements still wait for the new device\'s identifier' })
  async pendingCount(@Query('sourceId') sourceId?: string) {
    return { pending: await this.replacements.pendingCount(sourceId ? Number(sourceId) : undefined) };
  }

  @Post(':id/map')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_METER_RESOLVE)
  @ApiOperation({ summary: 'Map the new device\'s identifier (valid from the replacement date) and recover the readings that arrived under it before it was mapped' })
  @ApiParam({ name: 'id', type: Number })
  map(@Param('id', ParseIntPipe) id: number, @Body() dto: MapReplacementDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.replacements.map(id, dto, user?.sub);
  }

  @Post(':id/not-required')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_METER_RESOLVE)
  @ApiOperation({ summary: 'Say that this source needs no identifier for the new meter (with a reason)' })
  @ApiParam({ name: 'id', type: Number })
  notRequired(@Param('id', ParseIntPipe) id: number, @Body() dto: NotRequiredReplacementDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.replacements.markNotRequired(id, dto, user?.sub);
  }
}
