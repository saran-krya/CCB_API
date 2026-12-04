import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { BadRequestException, Body, Controller, Get, HttpCode, Logger, Param, ParseIntPipe, Post, Query, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { AUDIT_MODULE, READING_SOURCE_AUDIT_ACTION } from '../../audit/audit.constants';
import { AuditService } from '../../audit/audit.service';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { Inject } from '@nestjs/common';
import { RAW_PAYLOAD_STORAGE, RawPayloadStorage } from '../reading-ingestion/raw-payload-storage.service';
import { ImportFileDto, ImportListQueryDto, ImportRecordsDto, MappingQueryDto, MeterSearchQueryDto, RecordListQueryDto, RematchDto, ResolveRecordDto, SummaryQueryDto } from './dto/meter-master.dto';
import { IMPORT_CHANNEL, MAX_IMPORT_BYTES } from './meter-master.constants';
import { MeterMasterImportService } from './meter-master-import.service';
import { MeterMasterQueryService } from './meter-master-query.service';
import { MeterMasterResolutionService } from './meter-master-resolution.service';
import { MeterMatchingService } from './meter-matching.service';

/**
 * External meter master import and automatic mapping — the BUSINESS side of the meter reading sources (BUSINESS_ADMIN and the roles it delegates to). All of it maps a
 * provider's IDENTIFIERS to CCB meters (DTU / meter mapping — meter data); none of it installs, moves or replaces a meter (Unit-Meter Assignment, Engine 2, does). There is
 * no role gate: every route names its permission, and the platform administrator (SUPER_ADMIN) holds none of them. Reading is `READING_SOURCE_VIEW`, importing
 * `READING_SOURCE_METER_IMPORT`, deciding by hand and re-running matching `READING_SOURCE_METER_RESOLVE`, the original payload `READING_SOURCE_RAW_VIEW` (audited).
 */
@ApiBearerAuth()
@ApiTags('External Meter Import')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'meter-master', version: '1' })
export class MeterMasterImportController {
  private readonly logger = new Logger(MeterMasterImportController.name);

  constructor(
    private readonly importer: MeterMasterImportService,
    private readonly queries: MeterMasterQueryService,
    private readonly resolution: MeterMasterResolutionService,
    private readonly matching: MeterMatchingService,
    private readonly audit: AuditService,
    @Inject(RAW_PAYLOAD_STORAGE) private readonly storage: RawPayloadStorage,
  ) {}

  @Get('summary')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW)
  @ApiOperation({ summary: 'Counts: total imported, automatically mapped, manually mapped, pending review, rejected — all sources, or one.' })
  summary(@Query() query: SummaryQueryDto) {
    return this.queries.summary(query.sourceId);
  }

  @Get('mapping')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW)
  @ApiOperation({ summary: 'The field mapping the source was last imported with (or an empty skeleton), to start the next import from.' })
  mapping(@Query() query: MappingQueryDto) {
    return this.queries.lastMapping(query.sourceId);
  }

  // ── importing ───────────────────────────────────────────────────────────────────────────
  @Post('imports')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_METER_IMPORT)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_BYTES, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Imports a provider\'s meter master file (CSV, Excel, JSON or XML) through the field mapping, and maps what can be mapped on verified evidence. dryRun=true writes nothing. Importing the same data again is safe.' })
  async importFile(@Body() body: ImportFileDto, @UploadedFile() file: Express.Multer.File | undefined, @CurrentUser() user?: AuthenticatedUser) {
    if (!file) throw new BadRequestException('Send the meter master file (field "file").');
    let mapping: unknown;
    try {
      mapping = JSON.parse(body.mapping);
    } catch {
      throw new BadRequestException('The mapping is not valid JSON.');
    }
    return this.importer.run({ sourceId: body.sourceId, channel: IMPORT_CHANNEL.FILE, mapping, content: file.buffer, fileName: file.originalname, dryRun: body.dryRun === true, userId: user?.sub ?? null });
  }

  @Post('imports/records')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_METER_IMPORT)
  @ApiOperation({ summary: 'The same import with the provider\'s records posted as JSON (up to 100 KB per request — a larger list goes in as a file). Importing the same records again is safe.' })
  importRecords(@Body() dto: ImportRecordsDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.importer.run({
      sourceId: dto.sourceId,
      channel: IMPORT_CHANNEL.API,
      mapping: dto.mapping,
      content: Buffer.from(JSON.stringify(dto.records)),
      fileName: null,
      dryRun: dto.dryRun === true,
      userId: user?.sub ?? null,
    });
  }

  @Get('imports')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW)
  @ApiOperation({ summary: 'Import history: who imported what, when, and the counts.' })
  imports(@Query() query: ImportListQueryDto) {
    return this.queries.listImports({ page: query.page, limit: query.limit, sourceId: query.sourceId });
  }

  @Get('imports/:id')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW)
  @ApiParam({ name: 'id', type: Number })
  importOne(@Param('id', ParseIntPipe) id: number) {
    return this.queries.getImport(id);
  }

  @Get('imports/:id/raw')
  @Permission(ACTION_CODES.READING_SOURCE_RAW_VIEW)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Downloads the original payload of an import exactly as received. Audited.' })
  async downloadRaw(@Param('id', ParseIntPipe) id: number, @CurrentUser() user: AuthenticatedUser | undefined, @Res() res: Response): Promise<void> {
    const raw = await this.queries.rawOf(id);
    if (!(await this.storage.exists(raw.ref))) throw new BadRequestException('The stored payload is no longer on file.');
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: raw.sourceId, action: READING_SOURCE_AUDIT_ACTION.RAW_DOWNLOAD, oldValue: null, newValue: { meterMasterImportId: id, contentHash: raw.contentHash }, performedBy: user?.sub ?? null });
    const safe = (raw.fileName ?? `meter-master-${id}.${raw.format}`).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 100) || `meter-master-${id}.${raw.format}`;
    res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${safe}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    const stream = this.storage.openStream(raw.ref);
    stream.on('error', (err) => {
      this.logger.error(`Import ${id} payload could not be read: ${err.message}`);
      if (!res.headersSent) res.status(500).json({ success: false, message: 'The stored payload could not be read.' });
      else res.destroy();
    });
    stream.pipe(res);
  }

  // ── the records ─────────────────────────────────────────────────────────────────────────
  @Get('records')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW)
  @ApiOperation({ summary: 'The provider meters: mapped, waiting for a decision (the exception queue) or rejected — filter by source, import, status, exception type, search.' })
  records(@Query() query: RecordListQueryDto) {
    return this.queries.listRecords(query);
  }

  @Get('records/meters')
  @Permission(ACTION_CODES.READING_SOURCE_METER_RESOLVE)
  @ApiOperation({ summary: 'CCB meters matching a search, with where they are installed and which identifiers of the source they already carry — for choosing one by hand.' })
  async meters(@Query() query: MeterSearchQueryDto) {
    const found = await this.matching.searchMeters(query.sourceId, query.search);
    return { items: found.map((m) => ({ id: m.id, subMeterCode: m.subMeterCode, serialNumber: m.serialNumber, status: m.status, unit: m.assignment?.unitNumber ?? null, property: m.assignment?.propertyName ?? null, installedSince: m.assignment?.effectiveFrom ?? null, mappedExternalIds: m.mappedExternalIds })) };
  }

  @Post('records/rematch')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_METER_RESOLVE)
  @ApiOperation({ summary: 'Re-runs matching for the records waiting for a decision (after a meter was installed or a replacement recorded in CCB). Decides nothing by hand.' })
  rematch(@Body() dto: RematchDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.resolution.rematch(dto, user?.sub ?? null);
  }

  @Get('records/:id')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW)
  @ApiParam({ name: 'id', type: Number })
  record(@Param('id', ParseIntPipe) id: number) {
    return this.queries.getRecord(id);
  }

  @Post('records/:id/resolve')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_METER_RESOLVE)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Decides a record by hand — map it to a chosen CCB meter, or reject it — with a reason that is kept and audited. Never installs, moves or replaces a meter.' })
  resolve(@Param('id', ParseIntPipe) id: number, @Body() dto: ResolveRecordDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.resolution.resolve(id, dto, user?.sub ?? null);
  }
}
