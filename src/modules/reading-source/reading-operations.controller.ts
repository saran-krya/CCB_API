import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { FilesQueryDto } from './dto/reading-files.dto';
import { ExpectedQueryDto, ListQueryDto, ResolveConflictDto } from './dto/reading-source.dto';
import { ReadingConflictService } from './reading-conflict.service';
import { ReadingFilesService } from './reading-files.service';
import { toBusinessSourceSummary } from './reading-operations.mapper';
import { ReadingSourceMonitorService } from './reading-source-monitor.service';

/**
 * "Meter Reading Operations" — the business view of ingestion, whatever the source: how each source is doing, the batches that arrived, the readings that
 * conflict with what is already stored, and what is missing. It sits beside the existing `/sftp/*` monitoring routes (files, estate summary), which keep working.
 *
 * Gated like the SFTP monitor it grows out of (`SFTP_MONITOR_VIEW`), and deciding a conflict needs the same permission as correcting a reading
 * (`METER_READING_APPROVE`). A business user never sees a source's configuration, credentials, mapping or raw payloads — those stay in the administration console.
 */
@ApiBearerAuth()
@ApiTags('Meter Reading Operations')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'reading-operations', version: '1' })
export class ReadingOperationsController {
  constructor(
    private readonly monitor: ReadingSourceMonitorService,
    private readonly conflicts: ReadingConflictService,
    private readonly files: ReadingFilesService,
  ) {}

  @Get('sources')
  @Permission(ACTION_CODES.SFTP_MONITOR_VIEW)
  @ApiOperation({ summary: 'Every source with how it is doing (health, last run, last 24 hours, open conflicts). No configuration or credentials.' })
  async sources() {
    return (await this.monitor.overview()).map(toBusinessSourceSummary);
  }

  @Get('batches')
  @Permission(ACTION_CODES.SFTP_MONITOR_VIEW)
  @ApiOperation({ summary: 'The batches received from every source, newest first (filter by source, status, file name or batch key).' })
  batches(@Query() query: ListQueryDto) {
    return this.monitor.listBatches(null, query);
  }

  @Get('batches/:batchId')
  @Permission(ACTION_CODES.SFTP_MONITOR_VIEW)
  @ApiParam({ name: 'batchId', type: Number })
  batch(@Param('batchId', ParseIntPipe) batchId: number) {
    return this.monitor.getBatch(batchId);
  }

  @Get('files')
  @Permission(ACTION_CODES.SFTP_MONITOR_VIEW)
  @ApiOperation({
    summary: 'Everything every source received, newest first — files, API responses, webhook deliveries, message groups — with the SFTP file log (including expected files that never arrived) in the same list.',
  })
  listFiles(@Query() query: FilesQueryDto) {
    return this.files.list(query);
  }

  @Get('expected/:sourceId')
  @Permission(ACTION_CODES.SFTP_MONITOR_VIEW)
  @ApiParam({ name: 'sourceId', type: Number })
  @ApiOperation({ summary: 'What a source owes for a day and which deliveries or meters are missing.' })
  expected(@Param('sourceId', ParseIntPipe) sourceId: number, @Query() query: ExpectedQueryDto) {
    return this.monitor.expected(sourceId, query.date);
  }

  // The fixed path is declared above ":id" so it is never read as a conflict id.
  @Get('conflicts/count')
  @Permission(ACTION_CODES.SFTP_MONITOR_VIEW)
  @ApiOperation({ summary: 'How many conflicting readings wait for a decision.' })
  conflictCount() {
    return this.conflicts.count();
  }

  @Get('conflicts')
  @Permission(ACTION_CODES.SFTP_MONITOR_VIEW)
  @ApiOperation({ summary: 'Readings that arrived with a DIFFERENT value than the one already stored for the same meter and day. Open ones by default.' })
  listConflicts(@Query() query: ListQueryDto) {
    return this.conflicts.list(query);
  }

  @Post('conflicts/:id/resolve')
  @HttpCode(200)
  @Permission(ACTION_CODES.METER_READING_APPROVE)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Keeps the stored reading, or corrects it to the incoming value (it then goes back to pending, to be approved as a separate step). A reason is required.' })
  resolveConflict(@Param('id', ParseIntPipe) id: number, @Body() dto: ResolveConflictDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.conflicts.resolve(id, dto, user?.sub);
  }
}
