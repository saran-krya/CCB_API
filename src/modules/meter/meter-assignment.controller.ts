import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Body, Controller, Get, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import {
  AssignMeterDto,
  CommissionMeterDto,
  MeterAssignmentQueryDto,
  RecordAssignmentReadingDto,
  ReplaceMeterDto,
  UnassignMeterDto,
} from './dto/meter-assignment.dto';
import { MeterAssignmentService } from './meter-assignment.service';

/**
 * Meter assignment history and the actions that write it. Mapping, taking a meter off a unit, replacing it and recording its commissioning are all "which unit does this
 * meter measure" changes, so they accept the SAME two codes the existing PATCH sub-meters/:id edit accepts for the unit (METER_MAPPING, whose own description says exactly that,
 * or METER_INVENTORY_EDIT, the full edit): a role that could map or unmap a meter before still can, and no role gains a door it did not have. Reading the history needs the same view
 * codes as the meter lists.
 */
@ApiBearerAuth()
@ApiTags('Meter assignments')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'meters', version: '1' })
export class MeterAssignmentController {
  constructor(private readonly assignments: MeterAssignmentService) {}

  @Get('assignments')
  @Permission(ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW)
  @ApiOperation({ summary: 'Paginated meter assignment history — filter by sub meter, unit or property, open or ended' })
  list(@Query() query: MeterAssignmentQueryDto) {
    return this.assignments.list(query);
  }

  @Get('sub-meters/:id/assignments')
  @Permission(ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW)
  @ApiOperation({ summary: 'Every period one sub meter measured a unit (newest first): effective dates, commissioning, final reading, who and why' })
  @ApiParam({ name: 'id', type: Number })
  listForSubMeter(@Param('id', ParseIntPipe) id: number) {
    return this.assignments.listForSubMeter(id);
  }

  @Post('sub-meters/:id/assign')
  @Permission(ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT)
  @ApiOperation({ summary: 'Map a sub meter that has no unit to a unit, from a date (default today)' })
  @ApiParam({ name: 'id', type: Number })
  assign(@Param('id', ParseIntPipe) id: number, @Body() dto: AssignMeterDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.assignments.assign(id, dto, user?.sub);
  }

  @Post('sub-meters/:id/unassign')
  @Permission(ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT)
  @ApiOperation({ summary: 'Take a sub meter off its unit and return it to stock; the assignment is closed with a reason, never deleted' })
  @ApiParam({ name: 'id', type: Number })
  unassign(@Param('id', ParseIntPipe) id: number, @Body() dto: UnassignMeterDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.assignments.unassign(id, dto, user?.sub);
  }

  @Post('sub-meters/:id/replace')
  @Permission(ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT)
  @ApiOperation({
    summary:
      'Replace the meter measuring a unit with another meter of the same property, atomically: the old assignment ends (last reading kept), ' +
      'the old meter is retired, the new meter starts on the same unit. Readings and history of both meters are preserved.',
  })
  @ApiParam({ name: 'id', type: Number, description: 'The outgoing meter' })
  replace(@Param('id', ParseIntPipe) id: number, @Body() dto: ReplaceMeterDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.assignments.replace(id, dto, user?.sub);
  }

  // Its OWN dedicated code, not the mapping / edit pair above: the figure this fills in is what a replaced unit is billed by, so the right to map or edit a meter is never
  // enough to supply it. It only fills a blank (never overwrites), needs a reason and is audited — see MeterAssignmentService.recordMissingReading.
  @Post('assignments/:id/record-reading')
  @Permission(ACTION_CODES.METER_ASSIGNMENT_RECORD_READING)
  @ApiOperation({
    summary:
      'Record a reading that was never recorded for an assignment: the final reading of a meter that came off a unit, or the opening reading of one that took it over. ' +
      'Only fills a blank (an existing reading is never overwritten), checked against the meter\'s own readings, needs a reason, audited.',
  })
  @ApiParam({ name: 'id', type: Number, description: 'The meter assignment (one row of the history)' })
  recordReading(@Param('id', ParseIntPipe) id: number, @Body() dto: RecordAssignmentReadingDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.assignments.recordMissingReading(id, dto, user?.sub);
  }

  @Post('sub-meters/:id/commission')
  @Permission(ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT)
  @ApiOperation({ summary: 'Record the commissioning of a mapped sub meter: the date and the baseline (initial) reading' })
  @ApiParam({ name: 'id', type: Number })
  commission(@Param('id', ParseIntPipe) id: number, @Body() dto: CommissionMeterDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.assignments.commission(id, dto, user?.sub);
  }
}
