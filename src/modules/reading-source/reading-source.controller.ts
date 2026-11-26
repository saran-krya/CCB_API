import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Logger,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';
import { ReadingRawPayload } from '../reading-ingestion/entities/reading-raw-payload.entity';
import {
  CreateReadingSourceDto,
  ExpectedQueryDto,
  ListQueryDto,
  MeterExternalIdDto,
  PreviewMappingDto,
  PreviewMappingUploadDto,
  TestDraftConnectionDto,
  UpdateReadingSourceDto,
} from './dto/reading-source.dto';
import { BUSINESS_ACCESS, FULL_ACCESS, PLATFORM_ACCESS, SourceAccess } from './reading-source-connection';
import { ReadingSourceMonitorService } from './reading-source-monitor.service';
import { ReadingSourceService } from './reading-source.service';

/** A sample payload for the mapping preview: a few MB at most (the JSON body of every other route is limited to 100 KB). */
export const MAX_SAMPLE_BYTES = 5 * 1024 * 1024;

/** Per-IP limit of the routes that reach out to another system or issue a secret (on top of the global limit). */
const OUTBOUND_LIMIT = { default: { limit: 30, ttl: 60_000 } };

const EXTENSION_BY_TYPE: Record<string, string> = {
  'text/csv': 'csv',
  'application/json': 'json',
  'application/xml': 'xml',
  'text/xml': 'xml',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
};

/** The name a raw payload is downloaded as — never more than letters, digits, dot, dash and underscore, whatever the sender called the file. */
export function rawDownloadName(payload: Pick<ReadingRawPayload, 'id' | 'fileName' | 'batchKey' | 'contentType'>): string {
  const base = (payload.fileName || payload.batchKey || `batch-${payload.id}`).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 120) || `batch-${payload.id}`;
  if (/\.(csv|json|xml|xlsx|txt|bin)$/i.test(base)) return base;
  return `${base}.${EXTENSION_BY_TYPE[(payload.contentType ?? '').toLowerCase()] ?? 'bin'}`;
}

/**
 * Meter reading sources, split by responsibility (docs/READING_SOURCE_RESPONSIBILITIES.md). There is no role gate here: EVERY route names the action it needs, so access follows
 * the permission and nothing else.
 *   - READING_SOURCE_VIEW / _MANAGE / _TRIGGER / _RAW_VIEW — the BUSINESS side (BUSINESS_ADMIN and the roles it creates): register a source, its business settings, mapping, schedule,
 *     expected deliveries, retention, meter identifiers; enable / disable / pause / resume; run now; monitor; raw payload downloads.
 *   - READING_SOURCE_CONNECTION_MANAGE, _TEST — the PLATFORM side (SUPER_ADMIN alone; platform permissions no policy can grant): the connection (address, credentials,
 *     certificates, network allow-list, webhook secret) and connection tests. The platform administrator reads a source (adapters, list, one) and completes its CONNECTION —
 *     nothing else: it registers nothing, changes no business setting and sees no run, batch or reading.
 * Which fields of a source are connection fields is decided by ReadingSourceService (reading-source-connection.ts): the caller's `access` is worked out here, once per request, from the
 * live permission set — a role revoked a moment ago stops counting on the next request.
 *
 * Nothing here ever returns a credential: a source's secrets are write-only, a read says only which settings are configured, and a caller without the connection permission does not
 * even receive the connection's values. The fixed paths are declared above `:id` so they are never read as a source id.
 */
@ApiBearerAuth()
@ApiTags('Reading Sources')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'reading-sources', version: '1' })
export class ReadingSourceController {
  private readonly logger = new Logger(ReadingSourceController.name);

  constructor(
    private readonly sources: ReadingSourceService,
    private readonly monitor: ReadingSourceMonitorService,
    private readonly rolePermissions: RolePermissionsService,
  ) {}

  /** What this caller may do to a source's connection — READING_SOURCE_CONNECTION_MANAGE, from the live roles (and inline policies) of the principal; false when there is no principal. */
  private async accessOf(user?: AuthenticatedUser): Promise<SourceAccess> {
    const roleIds = user ? (user.roleIds ?? [user.roleId]) : [];
    if (roleIds.length === 0) return BUSINESS_ACCESS;
    if (!(await this.rolePermissions.rolesHaveAction(roleIds, ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE, user?.sub))) return BUSINESS_ACCESS;
    // A holder of the connection permission is the platform administrator: it manages a source's business settings only if it ALSO holds READING_SOURCE_MANAGE
    // (it does not — it completes the connection of a source the business registered, and nothing else).
    return (await this.rolePermissions.rolesHaveAction(roleIds, ACTION_CODES.READING_SOURCE_MANAGE, user?.sub)) ? FULL_ACCESS : PLATFORM_ACCESS;
  }

  // ── reference ───────────────────────────────────────────────────────────────────────────────────────────────────
  @Get('adapters')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW, ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE)
  @ApiOperation({ summary: 'The registered source types, with the fields each one needs (the configuration form is generated from this).' })
  @RouteScope(ROUTE_SCOPE.SHARED)
  adapters() {
    return this.sources.adapters();
  }

  @Get('health')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW)
  @ApiOperation({ summary: 'Every source with its health, last run, last-24-hours activity and open conflicts.' })
  async health(@CurrentUser() user?: AuthenticatedUser) {
    return this.monitor.overview(await this.accessOf(user));
  }

  @Post('test-connection')
  @Throttle(OUTBOUND_LIMIT)
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_TEST)
  @ApiOperation({ summary: 'Tests settings that are not saved yet. Reads nothing into CCB; a refused address is reported, never reached.' })
  @RouteScope(ROUTE_SCOPE.SYSTEM)
  testDraft(@Body() dto: TestDraftConnectionDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.testDraft(dto, user?.sub);
  }

  @Post('preview-mapping')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_MANAGE)
  @ApiOperation({ summary: 'Shows what a small sample payload (sent in the body) would become under a mapping. Writes nothing.' })
  preview(@Body() dto: PreviewMappingDto) {
    return this.sources.previewMapping(dto.sourceId ?? null, dto);
  }

  @Post('preview-mapping/upload')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_MANAGE)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_SAMPLE_BYTES, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'The same preview with the sample sent as an uploaded file (CSV / XLSX / JSON / XML, up to 5 MB). Writes nothing.' })
  async previewUpload(@Body() body: PreviewMappingUploadDto, @UploadedFile() file?: Express.Multer.File) {
    let mapping: Record<string, unknown> | undefined;
    if (body.mapping !== undefined && body.mapping.trim() !== '') {
      try {
        const parsed: unknown = JSON.parse(body.mapping);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
        mapping = parsed as Record<string, unknown>;
      } catch {
        throw new BadRequestException('The mapping is not valid JSON.');
      }
    }
    if (!file && body.payloadText === undefined) throw new BadRequestException('Send a sample file (field "file") or its text (field "payloadText").');
    return this.sources.previewMapping(body.sourceId ?? null, {
      mapping,
      payloadBase64: file ? file.buffer.toString('base64') : undefined,
      payloadText: file ? undefined : body.payloadText,
      fileName: body.fileName ?? file?.originalname,
    });
  }

  // ── batches (every source) ──────────────────────────────────────────────────────────────────────────────────────
  @Get('batches/:batchId')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW)
  @ApiParam({ name: 'batchId', type: Number })
  @ApiOperation({ summary: 'One batch: what was received, what became of it, and whether the raw bytes are still on file.' })
  batch(@Param('batchId', ParseIntPipe) batchId: number) {
    return this.monitor.getBatch(batchId);
  }

  @Get('batches/:batchId/raw')
  @Permission(ACTION_CODES.READING_SOURCE_RAW_VIEW)
  @ApiParam({ name: 'batchId', type: Number })
  @ApiOperation({ summary: 'Downloads the raw bytes of a batch exactly as received. Audited: who took which payload is on record.' })
  async downloadRaw(@Param('batchId', ParseIntPipe) batchId: number, @CurrentUser() user: AuthenticatedUser | undefined, @Res() res: Response): Promise<void> {
    const { payload, stream } = await this.monitor.openRaw(batchId, user?.sub);
    // always an opaque download, never a content type the sender chose: a payload is untrusted bytes and must not be rendered by the browser
    res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${rawDownloadName(payload)}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    stream.on('error', (err) => {
      this.logger.error(`Raw payload ${payload.id} could not be read: ${err.message}`);
      if (!res.headersSent) res.status(500).json({ success: false, message: 'The raw payload could not be read.' });
      else res.destroy();
    });
    stream.pipe(res);
  }

  // ── sources ─────────────────────────────────────────────────────────────────────────────────────────────────────
  @Get()
  @Permission(ACTION_CODES.READING_SOURCE_VIEW, ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE)
  @ApiOperation({ summary: 'All sources (the legacy SFTP source included). Credentials are never returned.' })
  @RouteScope(ROUTE_SCOPE.SHARED)
  async list(@CurrentUser() user?: AuthenticatedUser) {
    return this.sources.list(await this.accessOf(user));
  }

  @Post()
  @Permission(ACTION_CODES.READING_SOURCE_MANAGE)
  @ApiOperation({ summary: 'Registers a source. Validated by its adapter; credentials are stored encrypted. A new source starts disabled unless "enabled" is true.' })
  async create(@Body() dto: CreateReadingSourceDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.create(dto, user?.sub, await this.accessOf(user));
  }

  @Get(':id')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW, ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  @RouteScope(ROUTE_SCOPE.SHARED)
  async findOne(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.findOne(id, await this.accessOf(user));
  }

  @Patch(':id')
  @Permission(ACTION_CODES.READING_SOURCE_MANAGE, ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Updates a source. A credential left out is kept; a null one is removed. Changing the network allow-list is audited on its own.' })
  @RouteScope(ROUTE_SCOPE.SHARED)
  async update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateReadingSourceDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.update(id, dto, user?.sub, await this.accessOf(user));
  }

  @Delete(':id')
  @Permission(ACTION_CODES.READING_SOURCE_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Deletes a source that has never received anything. A source that has received data is not deleted (409): disable it instead, its batches and readings keep their trace.' })
  remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.remove(id, user?.sub);
  }

  @Post(':id/enable')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  async enable(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.setEnabled(id, true, user?.sub, await this.accessOf(user));
  }

  @Post(':id/disable')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  async disable(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.setEnabled(id, false, user?.sub, await this.accessOf(user));
  }

  @Post(':id/pause')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  async pause(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.pause(id, user?.sub, await this.accessOf(user));
  }

  @Post(':id/resume')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Resumes a paused source (also after an authentication failure or an open circuit — fix the cause first).' })
  async resume(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.resume(id, user?.sub, await this.accessOf(user));
  }

  @Post(':id/test-connection')
  @Throttle(OUTBOUND_LIMIT)
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_TEST)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Tests the saved connection. Reads nothing into CCB.' })
  @RouteScope(ROUTE_SCOPE.SYSTEM)
  testConnection(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.testConnection(id, user?.sub);
  }

  @Post(':id/run')
  @Throttle(OUTBOUND_LIMIT)
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_TRIGGER)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Runs a pull source now (the legacy source runs the SFTP job). 409 while a run is already in progress.' })
  run(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.runNow(id, user?.sub);
  }

  @Post(':id/preview-mapping')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'The mapping preview for a saved source (its saved mapping when none is sent).' })
  previewForSource(@Param('id', ParseIntPipe) id: number, @Body() dto: PreviewMappingDto) {
    return this.sources.previewMapping(id, dto);
  }

  @Post(':id/webhook-secret')
  @Throttle(OUTBOUND_LIMIT)
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Issues a new webhook secret for a push source — returned in plain text this ONE time; the previous secret stops working at once. A connection secret: platform administrator only.' })
  @RouteScope(ROUTE_SCOPE.SYSTEM)
  async webhookSecret(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.generateWebhookSecret(id, user?.sub, await this.accessOf(user));
  }

  @Post(':id/purge-raw')
  @HttpCode(200)
  @Permission(ACTION_CODES.READING_SOURCE_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Deletes the raw payload files that passed this source\'s retention period. Refused for a source with no retention policy.' })
  purgeRaw(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.monitor.purgeExpired(id, user?.sub);
  }

  @Get(':id/runs')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW)
  @ApiParam({ name: 'id', type: Number })
  async runs(@Param('id', ParseIntPipe) id: number, @Query() query: ListQueryDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.monitor.listRuns(id, query, await this.accessOf(user));
  }

  @Get(':id/batches')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW)
  @ApiParam({ name: 'id', type: Number })
  batches(@Param('id', ParseIntPipe) id: number, @Query() query: ListQueryDto) {
    return this.monitor.listBatches(id, query);
  }

  @Get(':id/expected')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Expected-versus-received for a day: the deliveries or meters this source owes and which are missing.' })
  expected(@Param('id', ParseIntPipe) id: number, @Query() query: ExpectedQueryDto) {
    return this.monitor.expected(id, query.date);
  }

  @Get(':id/aliases')
  @Permission(ACTION_CODES.READING_SOURCE_VIEW)
  @ApiParam({ name: 'id', type: Number })
  aliases(@Param('id', ParseIntPipe) id: number, @Query() query: ListQueryDto) {
    return this.sources.listAliases(id, query);
  }

  @Post(':id/aliases')
  @Permission(ACTION_CODES.READING_SOURCE_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  @ApiOperation({ summary: 'Maps an identifier the source uses for a meter to a CCB sub meter.' })
  addAlias(@Param('id', ParseIntPipe) id: number, @Body() dto: MeterExternalIdDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.addAlias(id, dto, user?.sub);
  }

  @Delete(':id/aliases/:aliasId')
  @Permission(ACTION_CODES.READING_SOURCE_MANAGE)
  @ApiParam({ name: 'id', type: Number })
  @ApiParam({ name: 'aliasId', type: Number })
  removeAlias(@Param('id', ParseIntPipe) id: number, @Param('aliasId', ParseIntPipe) aliasId: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.removeAlias(id, aliasId, user?.sub);
  }
}
