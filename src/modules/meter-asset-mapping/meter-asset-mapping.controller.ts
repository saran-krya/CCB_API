import { BadRequestException, Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Query, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import {
  ApproveMappingDto,
  CandidateQueryDto,
  ImportFileDto,
  ImportListQueryDto,
  ImportRecordsDto,
  MappingFieldMappingQueryDto,
  MappingRecordQueryDto,
  MappingSummaryQueryDto,
  RejectMappingDto,
  ResolveReferenceDto,
  RetryMappingsDto,
} from './dto/meter-asset-mapping.dto';
import { IMPORT_CHANNEL, MAPPING_FIELDS, MAX_IMPORT_BYTES } from './meter-asset-mapping.constants';
import { MeterAssetMappingImportService } from './meter-asset-mapping-import.service';
import { MeterAssetMappingQueryService } from './meter-asset-mapping-query.service';
import { MeterAssetMappingReviewService } from './meter-asset-mapping-review.service';
import { FieldMappingInput, readColumns } from './meter-asset-mapping.parser';

/**
 * Meter asset mapping: a provider's installation / asset mapping file (or posted records) is matched to CCB's records, the mappings that resolve uniquely are made, and everything else waits in an
 * exception queue for an authorized person. Reading follows the meter lists (METER_VIEW or METER_INVENTORY_VIEW). Everything that CHANGES a mapping — importing, resolving a reference, retrying,
 * approving, rejecting — needs the very codes that map a meter to a unit by hand (METER_MAPPING, or METER_INVENTORY_EDIT, the full edit): the workflow opens no door the screens did not have,
 * and a role that cannot map a meter cannot map one through a file either. Previewing (dryRun) writes nothing but still needs them: it reads a provider's data through CCB's identity table.
 */
@ApiBearerAuth()
@ApiTags('Meter asset mapping')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'meter-asset-mapping', version: '1' })
export class MeterAssetMappingController {
  constructor(
    private readonly importer: MeterAssetMappingImportService,
    private readonly review: MeterAssetMappingReviewService,
    private readonly queries: MeterAssetMappingQueryService,
  ) {}

  // ── reading ────────────────────────────────────────────────────────────────────────────────────────────────────────────────

  @Get('providers')
  @Permission(ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW)
  @ApiOperation({ summary: 'The providers an import can name: meter providers (master / sub meters) and master-data providers (properties / units).' })
  providers() {
    return this.queries.providers();
  }

  @Get('summary')
  @Permission(ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW)
  @ApiOperation({ summary: 'Counts: all mapping records, matched automatically, mapped by a person, pending review, invalid or conflicting, rejected.' })
  summary(@Query() query: MappingSummaryQueryDto) {
    return this.queries.summary(query.meterSourceId);
  }

  @Get('field-mapping')
  @Permission(ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW)
  @ApiOperation({ summary: 'The field mapping (and master-data provider) the meter provider was last imported with, to start the next import from.' })
  fieldMapping(@Query() query: MappingFieldMappingQueryDto) {
    return this.queries.lastFieldMapping(query.meterSourceId);
  }

  @Get('imports')
  @Permission(ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW)
  @ApiOperation({ summary: 'Import history: who imported which provider file, when, and the processing summary.' })
  imports(@Query() query: ImportListQueryDto) {
    return this.queries.listImports(query);
  }

  @Get('imports/:id')
  @Permission(ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW)
  @ApiParam({ name: 'id', type: Number })
  importOne(@Param('id', ParseIntPipe) id: number) {
    return this.queries.getImport(id);
  }

  @Get('records')
  @Permission(ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW)
  @ApiOperation({ summary: 'Paginated mapping records (master meter → property, sub meter → unit, sub meter → master meter) — filter by outcome, status, provider or import. status=pending_review is the exception queue.' })
  records(@Query() query: MappingRecordQueryDto) {
    return this.queries.listRecords(query);
  }

  @Get('records/:id')
  @Permission(ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'One mapping record with its history: who did what, when, the previous and the new state, and why.' })
  record(@Param('id', ParseIntPipe) id: number) {
    return this.queries.getRecord(id);
  }

  // ── importing ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

  @Post('columns')
  @HttpCode(200)
  @Permission(ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_BYTES, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'The column names and row count of a provider\'s file (CSV or Excel), for the field-mapping step. Reads only.' })
  async columns(@UploadedFile() file: Express.Multer.File | undefined) {
    if (!file) throw new BadRequestException('Send the file (field "file").');
    return readColumns(file.buffer, file.originalname);
  }

  @Post('imports')
  @HttpCode(200)
  @Permission(ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_BYTES, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary:
      'Imports a provider\'s installation / asset mapping file (CSV or Excel) through the field mapping: matches every row, makes the mappings that resolve uniquely and routes the rest to the exception queue. dryRun=true writes nothing (the preview). Importing the same file again is safe.',
  })
  async importFile(@Body() body: ImportFileDto, @UploadedFile() file: Express.Multer.File | undefined, @CurrentUser() user?: AuthenticatedUser) {
    if (!file) throw new BadRequestException('Send the mapping file (field "file").');
    return this.importer.run({
      meterSourceId: body.meterSourceId,
      masterDataSourceId: body.masterDataSourceId,
      channel: IMPORT_CHANNEL.FILE,
      content: file.buffer,
      fileName: file.originalname,
      fieldMapping: parseFieldMappingText(body.fieldMapping),
      applyMode: body.applyMode,
      dryRun: body.dryRun === true,
      userId: user?.sub ?? null,
    });
  }

  @Post('imports/records')
  @HttpCode(200)
  @Permission(ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT)
  @ApiOperation({ summary: 'The same import with the provider\'s mapping rows posted as JSON (up to 100 KB per request — a larger list goes in as a file). Importing the same rows again is safe.' })
  importRecords(@Body() dto: ImportRecordsDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.importer.run({
      meterSourceId: dto.meterSourceId,
      masterDataSourceId: dto.masterDataSourceId,
      channel: IMPORT_CHANNEL.API,
      records: dto.records,
      fieldMapping: dto.fieldMapping as FieldMappingInput | undefined,
      applyMode: dto.applyMode,
      dryRun: dto.dryRun === true,
      userId: user?.sub ?? null,
    });
  }

  @Get('candidates')
  @Permission(ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT)
  @ApiOperation({ summary: 'Existing CCB records (property, unit, master meter or sub meter) matching what was typed — what a person chooses from when resolving a reference. At most 20.' })
  candidates(@Query() query: CandidateQueryDto) {
    return this.queries.candidates(query);
  }

  // ── the exception workflow ─────────────────────────────────────────────────────────────────────────────────────────────────

  @Post('records/retry-open')
  @HttpCode(200)
  @Permission(ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT)
  @ApiOperation({ summary: 'Retries the matching of the open mappings (of a provider, of an import, or all) after master data was corrected — at most 1000 per call; the answer says how many remain.' })
  retryOpen(@Body() dto: RetryMappingsDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.review.retryOpen(dto, user?.sub ?? null);
  }

  @Post('records/:id/resolve')
  @HttpCode(200)
  @Permission(ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Resolves a reference of an open mapping by choosing the existing CCB record it means. The mapping is evaluated again with the choice and, if it now fits, waits for approval.' })
  resolve(@Param('id', ParseIntPipe) id: number, @Body() dto: ResolveReferenceDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.review.resolve(id, dto, user?.sub ?? null);
  }

  @Post('records/:id/retry')
  @HttpCode(200)
  @Permission(ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Retries the matching of one open or rejected mapping against what CCB holds now.' })
  retry(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.review.retry(id, user?.sub ?? null);
  }

  @Post('records/:id/approve')
  @HttpCode(200)
  @Permission(ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Approves a valid mapping that waits for a decision: the sub meter is mapped to the unit through the meter assignment service (same rules and history as mapping it by hand).' })
  approve(@Param('id', ParseIntPipe) id: number, @Body() dto: ApproveMappingDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.review.approve(id, dto, user?.sub ?? null);
  }

  @Post('records/:id/reject')
  @HttpCode(200)
  @Permission(ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Rejects a provider\'s mapping with a reason. A mapping that already holds cannot be rejected here: use Meter Lifecycle.' })
  reject(@Param('id', ParseIntPipe) id: number, @Body() dto: RejectMappingDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.review.reject(id, dto, user?.sub ?? null);
  }
}

/** The multipart field is JSON text: an object whose keys are logical fields and whose values are column names. Anything else is refused, never ignored. */
export function parseFieldMappingText(text: string | undefined): FieldMappingInput | undefined {
  if (text === undefined || text.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BadRequestException('The field mapping could not be read: send a JSON object of field name to column name.');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BadRequestException('The field mapping must be an object of logical field → column name.');
  const out: FieldMappingInput = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!(MAPPING_FIELDS as readonly string[]).includes(key)) throw new BadRequestException(`Unknown field "${key}" in the field mapping. The fields are: ${MAPPING_FIELDS.join(', ')}.`);
    if (value !== null && typeof value !== 'string') throw new BadRequestException(`The column for "${key}" must be text.`);
    out[key as keyof FieldMappingInput] = value as string | null;
  }
  return out;
}
