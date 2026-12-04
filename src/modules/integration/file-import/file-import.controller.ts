import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseEnumPipe, ParseIntPipe, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsEnum } from 'class-validator';
import { AuditService } from '../../../audit/audit.service';
import { AUDIT_MODULE, MASTER_DATA_AUDIT_ACTION } from '../../../audit/audit.constants';
import { AuthenticatedUser } from '../../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../../common/constants/action-codes.constants';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Permission } from '../../../common/decorators/permission.decorator';
import { ROUTE_SCOPE, RouteScope } from '../../../common/decorators/route-scope.decorator';
import { SYSTEM_ACTOR } from '../../../common/security/actor';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { IntegrationAccessService } from '../integration-access.service';
import { SyncQueryService } from '../sync/sync-query.service';
import { FILE_IMPORT_LIMITS } from './file-import.layout';
import { FileImportService, UploadedImportFile } from './file-import.service';

/** The multipart body of an import: the entity type the file holds (the file itself travels in the `file` field). */
export class ImportEntityDto {
  @IsEnum(MappedEntityType)
  entityType!: MappedEntityType;
}

const upload = FileInterceptor('file', { limits: { fileSize: FILE_IMPORT_LIMITS.maxBytes, files: 1 } });

/**
 * The file import of a source that is fed by CSV / Excel files — the second way records reach CCB (the first is the source's REST API). It is the business side of an integration source: importing writes real
 * Community / Property / Unit / meter inventory data and leaves a history, so it takes the same permissions a sync does — INTEGRATION_SOURCE_SYNC to preview and import, INTEGRATION_SOURCE_VIEW to read the
 * column guide. A source that is read from its API refuses the upload (409), and a source that imports files refuses every sync.
 */
@ApiBearerAuth()
@ApiTags('Integration File Import')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'integration-sources', version: '1' })
export class FileImportController {
  constructor(
    private readonly files: FileImportService,
    private readonly query: SyncQueryService,
    private readonly access: IntegrationAccessService,
    private readonly audit: AuditService,
  ) {}

  @Get(':id/import/guide/:entityType')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW)
  @ApiOperation({ summary: 'The columns a file for one entity type is read with (id, parent, change time, fields) and what a new record needs, with the size limits.' })
  guide(@Param('id', ParseIntPipe) id: number, @Param('entityType', new ParseEnumPipe(MappedEntityType)) entityType: MappedEntityType) {
    return this.files.guide(id, entityType);
  }

  @Post(':id/import/preview')
  @HttpCode(HttpStatus.OK)
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_SYNC)
  @UseInterceptors(upload)
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Preview a file import: what each row would do (create / update / skip / conflict / review / fail), with the problem rows by number. Nothing is written or recorded.' })
  preview(@Param('id', ParseIntPipe) id: number, @Body() dto: ImportEntityDto, @UploadedFile() file?: UploadedImportFile) {
    return this.files.preview(id, dto.entityType, file);
  }

  /** Starts the import in the background and answers at once with the RUNNING execution (202): `GET sync-executions/:id` shows its counters while it runs, `…/records` the rows that failed. */
  @Post(':id/import')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_SYNC)
  @UseInterceptors(upload)
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Import a CSV / Excel file of one entity type into a source that is fed by files. Starts in the background and answers with the running execution.' })
  async import(@Param('id', ParseIntPipe) id: number, @Body() dto: ImportEntityDto, @UploadedFile() file?: UploadedImportFile, @CurrentUser() user?: AuthenticatedUser) {
    const { execution, input } = await this.files.start(id, dto.entityType, file, user?.sub);
    await this.audit.record(
      {
        moduleName: AUDIT_MODULE.INTEGRATION_SOURCES,
        entityId: id,
        action: MASTER_DATA_AUDIT_ACTION.SYNC_RUN,
        // names and counts only — never a row's content
        newValue: { fileImport: { entityType: dto.entityType, fileName: input.fileName, rows: input.records.length + input.invalid.length, unreadableRows: input.invalid.length }, executionId: execution.id },
      },
      undefined,
      user ? { kind: 'user', id: user.sub, roleNames: user.roleNames ?? [user.roleName] } : SYSTEM_ACTOR,
    );
    return this.query.toExecutionResponse(execution, id, await this.access.of(user));
  }
}
