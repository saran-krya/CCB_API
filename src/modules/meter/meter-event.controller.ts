import { Body, Controller, Get, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { MeterEventQueryDto, ProposeMeterEventDto, RejectMeterEventDto, VerifyMeterEventDto } from './dto/meter-event.dto';
import { MeterEventService } from './meter-event.service';

/**
 * Meter events — a legitimate reset, register roll-over or baseline correction of a sub meter. Reading them needs the same view codes as the meter lists; PROPOSING one is its own
 * permission (METER_EVENT_RECORD) and VERIFYING or rejecting one another (METER_EVENT_VERIFY, an approval: never the proposer, never the SUPER_ADMIN).
 */
@ApiBearerAuth()
@ApiTags('Meter events')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'meters', version: '1' })
export class MeterEventController {
  constructor(private readonly events: MeterEventService) {}

  @Get('events')
  @Permission(ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW)
  @ApiOperation({ summary: 'Paginated meter events (resets, roll-overs, baseline corrections) — filter by sub meter, status or type' })
  list(@Query() query: MeterEventQueryDto) {
    return this.events.list(query);
  }

  @Get('events/:id')
  @Permission(ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW)
  @ApiOperation({ summary: 'One meter event: its figures, who proposed it and who verified it' })
  @ApiParam({ name: 'id', type: Number })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.events.findOne(id);
  }

  @Get('sub-meters/:id/events')
  @Permission(ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW)
  @ApiOperation({ summary: 'Every reset / roll-over / baseline correction of one sub meter, newest first' })
  @ApiParam({ name: 'id', type: Number })
  listForSubMeter(@Param('id', ParseIntPipe) id: number) {
    return this.events.listForSubMeter(id);
  }

  @Post('events')
  @Permission(ACTION_CODES.METER_EVENT_RECORD)
  @ApiOperation({ summary: 'Propose a reset, roll-over or baseline correction of a sub meter (optionally from the reading flagged "counter went backwards"). It changes nothing until another person verifies it.' })
  propose(@Body() dto: ProposeMeterEventDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.events.propose(dto, user?.sub);
  }

  @Post('events/:id/verify')
  @Permission(ACTION_CODES.METER_EVENT_VERIFY)
  @ApiOperation({ summary: 'Verify a proposed event (never the proposer). The pending readings it explains are re-evaluated in the same transaction.' })
  @ApiParam({ name: 'id', type: Number })
  verify(@Param('id', ParseIntPipe) id: number, @Body() dto: VerifyMeterEventDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.events.verify(id, dto, user?.sub);
  }

  @Post('events/:id/reject')
  @Permission(ACTION_CODES.METER_EVENT_VERIFY)
  @ApiOperation({ summary: 'Reject a proposed event with a reason: it stays on file as rejected and changes nothing.' })
  @ApiParam({ name: 'id', type: Number })
  reject(@Param('id', ParseIntPipe) id: number, @Body() dto: RejectMeterEventDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.events.reject(id, dto, user?.sub);
  }
}
