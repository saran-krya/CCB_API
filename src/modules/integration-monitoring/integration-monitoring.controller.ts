import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import {
  AcknowledgeAlertDto,
  AlertQueryDto,
  AssignExceptionDto,
  BatchQueryDto,
  DismissExceptionDto,
  ExceptionQueryDto,
  ReopenExceptionDto,
  ResolveAlertDto,
  RetryExceptionDto,
} from './dto/integration-monitoring.dto';
import { IntegrationAlertService } from './integration-alert.service';
import { IntegrationExceptionService } from './integration-exception.service';
import { IntegrationMonitorSweepService } from './integration-monitor-sweep.service';
import { IntegrationMonitoringService } from './integration-monitoring.service';

/**
 * Integration Monitoring: one place to see whether the meter integration is healthy (sources, batches), what needs attention (alerts) and what needs a person (the exception queue).
 *
 * Seeing it needs INTEGRATION_MONITOR_VIEW; changing anything — acknowledging or resolving an alert, assigning or dismissing an exception, running the check now — needs INTEGRATION_MONITOR_MANAGE.
 * Doing the WORK behind an exception (running a batch again, reprocessing a reading) is carried out by the service that owns the record and needs ITS permission as well
 * (READING_SOURCE_TRIGGER, METER_READING_REPROCESS, READING_SOURCE_METER_RESOLVE): the monitor never widens what a person may do. Every change is audited.
 */
@ApiBearerAuth()
@ApiTags('Integration Monitoring')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'integration-monitoring', version: '1' })
export class IntegrationMonitoringController {
  constructor(
    private readonly monitoring: IntegrationMonitoringService,
    private readonly alerts: IntegrationAlertService,
    private readonly exceptions: IntegrationExceptionService,
    private readonly sweep: IntegrationMonitorSweepService,
  ) {}

  @Get('overview')
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_VIEW)
  @ApiOperation({ summary: 'Source health (reading sources and provider synchronizations), what the last day and week brought in, failed batches, live alerts and the exception queue numbers' })
  overview() {
    return this.monitoring.overview();
  }

  @Get('batches')
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_VIEW)
  @ApiOperation({ summary: 'Batches (raw deliveries) with what each one did — filter by status, source and date' })
  batches(@Query() query: BatchQueryDto) {
    return this.monitoring.batches(query);
  }

  @Post('sweep')
  @HttpCode(200)
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_MANAGE)
  @ApiOperation({ summary: 'Run the monitoring check now (it also runs every 5 minutes): opens, refreshes and closes alerts, e-mails the new ones and refreshes the exception queue' })
  async runSweep() {
    const result = await this.sweep.sweep();
    return result ?? { skipped: 'A check is already running on this server.' };
  }

  // ───────────────────────────────────────── alerts ─────────────────────────────────────────────

  @Get('alerts')
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_VIEW)
  @ApiOperation({ summary: 'Alerts — active (open + acknowledged) by default; filter by status, severity, type and source' })
  listAlerts(@Query() query: AlertQueryDto) {
    return this.alerts.list(query);
  }

  @Get('alerts/summary')
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_VIEW)
  @ApiOperation({ summary: 'Live alerts by severity and type, and how many nobody has acknowledged (the badge)' })
  alertSummary() {
    return this.alerts.summary();
  }

  @Post('alerts/:id/acknowledge')
  @HttpCode(200)
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_MANAGE)
  @ApiOperation({ summary: 'Say you are dealing with an alert: it stays visible and no further reminder e-mail is sent for it' })
  @ApiParam({ name: 'id', type: Number })
  acknowledge(@Param('id', ParseIntPipe) id: number, @Body() dto: AcknowledgeAlertDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.alerts.acknowledge(id, dto.note, user?.sub);
  }

  @Post('alerts/:id/resolve')
  @HttpCode(200)
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_MANAGE)
  @ApiOperation({ summary: 'Close an alert with a note. If the condition still holds, the next check opens a new alert — acknowledge a problem that is still live instead' })
  @ApiParam({ name: 'id', type: Number })
  resolve(@Param('id', ParseIntPipe) id: number, @Body() dto: ResolveAlertDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.alerts.resolve(id, dto.note, user?.sub);
  }

  // ───────────────────────────────────────── exceptions ─────────────────────────────────────────

  @Get('exceptions')
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_VIEW)
  @ApiOperation({ summary: 'The exception queue — everything that needs a person: filter by category, status, severity, source, assignee, date or text' })
  listExceptions(@Query() query: ExceptionQueryDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.exceptions.list(query, user);
  }

  @Get('exceptions/summary')
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_VIEW)
  @ApiOperation({ summary: 'How many exceptions wait, by category, severity and status, how many nobody has, and how many are yours' })
  exceptionSummary(@CurrentUser() user?: AuthenticatedUser) {
    return this.exceptions.summary(user);
  }

  @Get('exceptions/:id')
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_VIEW)
  @ApiOperation({ summary: 'One exception with what to do about it, where to do it and which actions are available' })
  @ApiParam({ name: 'id', type: Number })
  getException(@Param('id', ParseIntPipe) id: number) {
    return this.exceptions.get(id);
  }

  @Post('exceptions/:id/assign')
  @HttpCode(200)
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_MANAGE)
  @ApiOperation({ summary: 'Give an exception to a person (who can open the monitor), or hand it back to the queue with assigneeId: null' })
  @ApiParam({ name: 'id', type: Number })
  assign(@Param('id', ParseIntPipe) id: number, @Body() dto: AssignExceptionDto, @CurrentUser() user: AuthenticatedUser) {
    return this.exceptions.assign(id, dto.assigneeId, dto.note, user);
  }

  @Post('exceptions/:id/dismiss')
  @HttpCode(200)
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_MANAGE)
  @ApiOperation({
    summary:
      'Close an exception as a known and accepted situation, with a reason. The record itself is not changed (a dismissed unlinked reading stays unbilled). A missing day is waived and a provider meter statement is dismissed through their own services.',
  })
  @ApiParam({ name: 'id', type: Number })
  dismiss(@Param('id', ParseIntPipe) id: number, @Body() dto: DismissExceptionDto, @CurrentUser() user: AuthenticatedUser) {
    return this.exceptions.dismiss(id, dto.reason, user);
  }

  @Post('exceptions/:id/reopen')
  @HttpCode(200)
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_MANAGE)
  @ApiOperation({ summary: 'Reopen a resolved or dismissed exception (it closes again at once if its record needs no attention)' })
  @ApiParam({ name: 'id', type: Number })
  reopen(@Param('id', ParseIntPipe) id: number, @Body() dto: ReopenExceptionDto, @CurrentUser() user: AuthenticatedUser) {
    return this.exceptions.reopen(id, dto.note, user);
  }

  @Post('exceptions/:id/retry')
  @HttpCode(200)
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_MANAGE)
  @ApiOperation({
    summary:
      'Run the work again through the service that owns the record: a failed batch is run again, an unlinked or flagged reading is re-evaluated (dryRun previews it), a provider meter is matched again. ' +
      'Needs the permission of that service as well (READING_SOURCE_TRIGGER, METER_READING_REPROCESS, READING_SOURCE_METER_RESOLVE).',
  })
  @ApiParam({ name: 'id', type: Number })
  retry(@Param('id', ParseIntPipe) id: number, @Body() dto: RetryExceptionDto, @CurrentUser() user: AuthenticatedUser) {
    return this.exceptions.retry(id, dto.reason, dto.dryRun === true, user);
  }
}
