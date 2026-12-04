import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { OrphanQueryDto, ReprocessReadingsDto, RetryBatchDto } from './dto/reading-recovery.dto';
import { ReadingRecoveryService } from './reading-recovery.service';

/**
 * Recovery on the Meter Reading Operations screen: the readings that could not be linked, reprocessing them once the mapping or the assignment was corrected (a preview first), and
 * running a failed batch again. Seeing the unlinked readings is part of monitoring (SFTP_MONITOR_VIEW); changing anything is not: reprocessing needs its own permission
 * (METER_READING_REPROCESS — it decides which unit a reading is billed to) and a failed batch is run again with the same permission that runs a source (READING_SOURCE_TRIGGER).
 */
@ApiBearerAuth()
@ApiTags('Meter Reading Operations')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'reading-operations', version: '1' })
export class ReadingRecoveryController {
  constructor(private readonly recovery: ReadingRecoveryService) {}

  @Get('orphans')
  @Permission(ACTION_CODES.SFTP_MONITOR_VIEW)
  @ApiOperation({ summary: 'Readings stored without a meter, or with a meter that measured no unit that day — and why (unknown meter / replaced device / no unit on the date)' })
  orphans(@Query() query: OrphanQueryDto) {
    return this.recovery.listOrphans(query);
  }

  @Get('orphans/summary')
  @Permission(ACTION_CODES.SFTP_MONITOR_VIEW)
  @ApiOperation({ summary: 'How many unlinked readings wait, by reason and by source' })
  orphanSummary() {
    return this.recovery.orphanSummary();
  }

  @Post('reprocess')
  @HttpCode(200)
  @Permission(ACTION_CODES.METER_READING_REPROCESS)
  @ApiOperation({
    summary:
      'Re-evaluate stored readings against the identifier mappings and the assignment history as they are now: one reading, a list, or a selection (source, meter identifier, date range, kind). ' +
      '`dryRun: true` computes exactly what would happen and writes nothing. Only pending readings are touched; a duplicate is set aside, a different value is quarantined as a conflict; every change is audited.',
  })
  reprocess(@Body() dto: ReprocessReadingsDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.recovery.reprocess(dto, user?.sub);
  }

  @Post('batches/:batchId/retry')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_TRIGGER)
  @ApiOperation({ summary: 'Run a FAILED batch again from its stored raw bytes (fix what made it fail first); idempotent' })
  @ApiParam({ name: 'batchId', type: Number })
  retryBatch(@Param('batchId', ParseIntPipe) batchId: number, @Body() dto: RetryBatchDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.recovery.retryBatch(batchId, dto.reason, user?.sub);
  }
}
