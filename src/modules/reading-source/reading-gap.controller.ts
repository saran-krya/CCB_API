import { Body, Controller, Get, HttpCode, NotFoundException, Post, Query } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Repository } from 'typeorm';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { GapQueryDto, ScanGapsDto, WaiveGapsDto } from './dto/reading-gap.dto';
import { ReadingGapService } from './reading-gap.service';

/**
 * Missing readings on the Meter Reading Operations screen: the days a reading was expected from a source and did not arrive (never estimated), a manual scan, and waiving days with a reason.
 * Seeing them is monitoring (SFTP_MONITOR_VIEW); scanning now uses the permission that runs a source (READING_SOURCE_TRIGGER); waiving is a decision about the data
 * (INTEGRATION_MONITOR_MANAGE, a reason required).
 */
@ApiBearerAuth()
@ApiTags('Meter Reading Operations')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'reading-operations/gaps', version: '1' })
export class ReadingGapController {
  constructor(
    private readonly gaps: ReadingGapService,
    @InjectRepository(ReadingSource) private readonly sources: Repository<ReadingSource>,
  ) {}

  @Get()
  @Permission(ACTION_CODES.SFTP_MONITOR_VIEW)
  @ApiOperation({ summary: 'Missing readings: the (source, meter, day) a reading was expected for and has not arrived — open by default' })
  list(@Query() query: GapQueryDto) {
    return this.gaps.list(query);
  }

  @Get('summary')
  @Permission(ACTION_CODES.SFTP_MONITOR_VIEW)
  @ApiOperation({ summary: 'How many missing readings are open, by source (optionally one property)' })
  summary(@Query('propertyId') propertyId?: string) {
    return this.gaps.summary(propertyId ? Number(propertyId) : undefined);
  }

  @Post('scan')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_TRIGGER)
  @ApiOperation({ summary: 'Scan one source for missing readings now (the days that have ended since the last scan, or an explicit range)' })
  async scan(@Body() dto: ScanGapsDto) {
    const source = await this.sources.findOne({ where: { id: dto.sourceId } });
    if (!source) throw new NotFoundException('Reading source not found.');
    const result = await this.gaps.scanSource(source, { from: dto.from, to: dto.to });
    await this.gaps.resolveArrived();
    return result;
  }

  @Post('waive')
  @HttpCode(200)
  @Permission(ACTION_CODES.INTEGRATION_MONITOR_MANAGE)
  @ApiOperation({ summary: 'Waive missing readings with a reason (no reading will come for those days). Never deleted; audited.' })
  waive(@Body() dto: WaiveGapsDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.gaps.waive(dto.ids, dto.reason, user?.sub);
  }
}
