import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ERROR_MESSAGES } from '../../../common/constants/error-messages.constants';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { INGESTION_METHOD, IntegrationSource } from '../entities/integration-source.entity';
import { SyncExecution } from '../entities/sync-execution.entity';
import { OWNABLE_FIELDS_BY_ENTITY, REQUIRED_FIELDS_BY_ENTITY } from '../integration.constants';
import { ImportInput, SyncOrchestratorService, SyncPreview } from '../sync/sync-orchestrator.service';
import { FILE_IMPORT_LIMITS, FileImportSettings, FileRow, effectiveFileLayout, normalizeRow, readFileRows } from './file-import.layout';
import { readImportFile } from './file-import.parser';

/** What the upload is, as the controller hands it over (multer's memory file, reduced to what is used). */
export interface UploadedImportFile {
  originalname: string;
  buffer: Buffer;
}

/** One column a file for an entity type is expected to carry, for the screen that tells a person what to send. */
export interface ImportColumnGuide {
  column: string;
  role: 'id' | 'parent' | 'updated_at' | 'field';
  /** A NEW record cannot be created without it. */
  required: boolean;
}

export interface ImportGuide {
  entityType: MappedEntityType;
  columns: ImportColumnGuide[];
  limits: { maxBytes: number; maxRows: number };
}

const snakeCase = (name: string): string => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

/**
 * The file import of a source that is fed by files: reads and checks the upload, then hands its rows to the engine (SyncOrchestratorService.previewImport / startImport). The file is read here — kind, encoding,
 * delimiter, size, rows, header — and every row becomes a record through the column layout the source states (file-import.layout.ts); what is done with the records is the engine's, exactly as for an API.
 */
@Injectable()
export class FileImportService {
  constructor(
    @InjectRepository(IntegrationSource) private readonly sources: Repository<IntegrationSource>,
    private readonly orchestrator: SyncOrchestratorService,
  ) {}

  private async loadFileSource(sourceId: number): Promise<IntegrationSource> {
    const source = await this.sources.findOne({ where: { id: sourceId }, select: { id: true, name: true, ingestionMethod: true, enabled: true, supportedEntities: true, connectorSettings: true } });
    if (!source) throw new NotFoundException(ERROR_MESSAGES.INTEGRATION_SOURCE_NOT_FOUND);
    if (source.ingestionMethod !== INGESTION_METHOD.FILE) throw new ConflictException('This source is read from its API: run a sync. Only a source that imports files takes an uploaded file.');
    return source;
  }

  /** The columns a file for `entityType` is read with, and what a new record needs: what the screen tells a person to send. */
  async guide(sourceId: number, entityType: MappedEntityType): Promise<ImportGuide> {
    const source = await this.loadFileSource(sourceId);
    if (!(source.supportedEntities ?? []).includes(entityType)) throw new BadRequestException(`This source is not set up to import ${entityType}.`);
    const layout = effectiveFileLayout(source.connectorSettings as FileImportSettings | null, entityType);
    const required = REQUIRED_FIELDS_BY_ENTITY[entityType] ?? [];
    const columns: ImportColumnGuide[] = [{ column: layout.idField, role: 'id', required: true }];
    if (layout.parentIdField) columns.push({ column: layout.parentIdField, role: 'parent', required: true });
    if (layout.updatedAtField) columns.push({ column: layout.updatedAtField, role: 'updated_at', required: false });
    for (const field of OWNABLE_FIELDS_BY_ENTITY[entityType] ?? []) columns.push({ column: snakeCase(field), role: 'field', required: required.includes(field) });
    return { entityType, columns, limits: { maxBytes: FILE_IMPORT_LIMITS.maxBytes, maxRows: FILE_IMPORT_LIMITS.maxRows } };
  }

  /** The upload read as records of `entityType`, or a 400 saying what is wrong with the file as a whole (its kind, its size, its header). Row problems are not errors here: they are reported row by row by the engine. */
  async read(sourceId: number, entityType: MappedEntityType, file: UploadedImportFile | undefined): Promise<ImportInput> {
    if (!file) throw new BadRequestException('Send the file in the "file" field.');
    const source = await this.loadFileSource(sourceId);
    if (!source.enabled) throw new ConflictException('Cannot import into a disabled source. Enable it first.');
    if (!(source.supportedEntities ?? []).includes(entityType)) throw new BadRequestException(`This source is not set up to import ${entityType}: add them to the data this source supplies first.`);
    const rows = await readImportFile(file.buffer, file.originalname);
    const settings = source.connectorSettings as FileImportSettings | null;
    this.assertHasIdColumn(rows, entityType, settings);
    const { records, invalid } = readFileRows(rows, entityType, settings);
    if (records.length === 0 && invalid.length === 0) throw new BadRequestException('The file has no rows with data.');
    return { entityType, records, invalid, fileName: file.originalname.slice(0, 255) };
  }

  /** A file with no id column at all cannot be read as this entity type: said once, with the columns it does have, instead of once per row. */
  private assertHasIdColumn(rows: readonly FileRow[], entityType: MappedEntityType, settings: FileImportSettings | null): void {
    const layout = effectiveFileLayout(settings, entityType);
    const seen = new Set<string>();
    for (const row of rows.slice(0, 200)) for (const name of Object.keys(normalizeRow(row.data))) seen.add(name);
    if (seen.size === 0 || seen.has(layout.idField)) return;
    const found = Object.keys(rows[0]?.data ?? {}).slice(0, 12).join(', ');
    throw new BadRequestException(
      `The file has no "${layout.idField}" column, which holds each record's id${found ? ` (the file's columns: ${found})` : ''}. Name the column that holds the id in this source's settings, or add one.`,
    );
  }

  async preview(sourceId: number, entityType: MappedEntityType, file: UploadedImportFile | undefined): Promise<SyncPreview> {
    return this.orchestrator.previewImport(sourceId, await this.read(sourceId, entityType, file));
  }

  async start(sourceId: number, entityType: MappedEntityType, file: UploadedImportFile | undefined, userId?: number): Promise<{ execution: SyncExecution; input: ImportInput }> {
    const input = await this.read(sourceId, entityType, file);
    const execution = await this.orchestrator.startImport(sourceId, input, userId);
    return { execution, input };
  }
}
