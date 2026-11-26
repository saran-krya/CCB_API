import { ApiProperty, ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsNotEmpty, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { ConflictStatus, ScheduleType } from '../../reading-ingestion/reading-source.constants';
import { SearchTerm } from '../../../common/dto/search-term.decorator';

/** Free-form JSON objects (configuration, credentials, mapping, policies) are checked by the adapter / mapping / policy validators — the whitelist only needs to know they are objects. */
export class CreateReadingSourceDto {
  @ApiProperty({ example: 'hes-main', description: 'Lower-case letters, digits and dashes.' })
  @IsString()
  @Matches(/^[a-z0-9][a-z0-9-]{2,49}$/, { message: 'code must be 3-50 characters: lower-case letters, digits and dashes, starting with a letter or digit' })
  code!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @ApiPropertyOptional()
  @IsString()
  @MaxLength(255)
  @IsOptional()
  description?: string | null;

  @ApiProperty({ example: 'rest_pull', description: 'One of the registered adapters (GET /reading-sources/adapters).' })
  @IsString()
  @MaxLength(60)
  adapterKey!: string;

  @ApiPropertyOptional({ description: 'Non-secret adapter configuration.' })
  @IsObject()
  @IsOptional()
  config?: Record<string, unknown>;

  @ApiPropertyOptional({ description: 'Credentials: stored encrypted, never returned by any read.' })
  @IsObject()
  @IsOptional()
  auth?: Record<string, unknown>;

  @ApiPropertyOptional({ description: 'The declarative mapping (see the mapping reference).' })
  @IsObject()
  @IsOptional()
  mapping?: Record<string, unknown> | null;

  @ApiPropertyOptional({ enum: ScheduleType })
  @IsEnum(ScheduleType)
  @IsOptional()
  scheduleType?: ScheduleType;

  @ApiPropertyOptional({ description: 'Minutes for an interval; a 5-field cron expression for cron.' })
  @IsString()
  @MaxLength(100)
  @IsOptional()
  scheduleValue?: string | null;

  @ApiPropertyOptional({ example: 'Asia/Dubai' })
  @IsString()
  @MaxLength(60)
  @IsOptional()
  timezone?: string;

  @ApiPropertyOptional({ example: { maxAttempts: 4, baseDelayMs: 1000, maxDelayMs: 30000 } })
  @IsObject()
  @IsOptional()
  retryPolicy?: Record<string, unknown> | null;

  @ApiPropertyOptional({ default: 5 })
  @IsInt()
  @Min(1)
  @Max(50)
  @IsOptional()
  breakerThreshold?: number;

  @ApiPropertyOptional({ description: 'Private / LAN hosts this source may reach: [{ host, port?, note? }] — exact hosts only.' })
  @IsArray()
  @IsOptional()
  networkAllowlist?: Array<{ host: string; port?: number; note?: string }> | null;

  @ApiPropertyOptional({ description: 'Expected deliveries: { type, cutoffTime?, communityIds?, propertyIds?, staleAfterHours? }' })
  @IsObject()
  @IsOptional()
  expectation?: Record<string, unknown> | null;

  @ApiPropertyOptional({ description: 'Days raw payloads are kept. Null = kept forever (nothing is ever deleted without a policy).' })
  @IsInt()
  @Min(1)
  @Max(3650)
  @IsOptional()
  retentionDays?: number | null;

  @ApiPropertyOptional({ default: false })
  @IsBoolean()
  @IsOptional()
  enabled?: boolean;
}

export class UpdateReadingSourceDto extends PartialType(OmitType(CreateReadingSourceDto, ['code', 'adapterKey'] as const)) {}

/** A connection test of settings that are not saved yet. */
export class TestDraftConnectionDto {
  @ApiProperty()
  @IsString()
  @MaxLength(60)
  adapterKey!: string;

  @ApiPropertyOptional()
  @IsObject()
  @IsOptional()
  config?: Record<string, unknown>;

  @ApiPropertyOptional()
  @IsObject()
  @IsOptional()
  auth?: Record<string, unknown>;

  @ApiPropertyOptional()
  @IsObject()
  @IsOptional()
  mapping?: Record<string, unknown> | null;

  @ApiPropertyOptional()
  @IsArray()
  @IsOptional()
  networkAllowlist?: Array<{ host: string; port?: number }> | null;

  @ApiPropertyOptional({ example: 'Asia/Dubai' })
  @IsString()
  @IsOptional()
  timezone?: string;
}

export class PreviewMappingDto {
  @ApiPropertyOptional({ description: 'Preview against this saved source (its saved mapping when none is sent, its meter identifiers always). Omitted: no source — identifiers are resolved against CCB meters only.' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  sourceId?: number;

  @ApiPropertyOptional({ description: 'The mapping being edited. Omitted: the saved one.' })
  @IsObject()
  @IsOptional()
  mapping?: Record<string, unknown>;

  @ApiPropertyOptional({ description: 'The sample payload as base64 (a CSV / XLSX / JSON / XML file).' })
  @IsString()
  @IsOptional()
  payloadBase64?: string;

  @ApiPropertyOptional({ description: 'The sample payload as text (JSON / XML / CSV).' })
  @IsString()
  @IsOptional()
  payloadText?: string;

  @ApiPropertyOptional({ description: 'The sample file name (used by a file-name pattern).' })
  @IsString()
  @MaxLength(255)
  @IsOptional()
  fileName?: string;
}

/** The same preview as a multipart upload (a sample file of up to 5 MB — a JSON body is limited to 100 KB): every field arrives as text. */
export class PreviewMappingUploadDto {
  @ApiPropertyOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  sourceId?: number;

  @ApiPropertyOptional({ description: 'The mapping being edited, as JSON text. Omitted: the saved one.' })
  @IsString()
  @MaxLength(200_000)
  @IsOptional()
  mapping?: string;

  @ApiPropertyOptional({ description: 'The sample as text, when it is not sent as a file.' })
  @IsString()
  @IsOptional()
  payloadText?: string;

  @ApiPropertyOptional()
  @IsString()
  @MaxLength(255)
  @IsOptional()
  fileName?: string;
}

export class MeterExternalIdDto {
  @ApiProperty({ description: 'The identifier the source uses for the meter.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  externalId!: string;

  @ApiProperty({ description: 'The CCB sub meter, by its business code.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  meterCode!: string;

  @ApiPropertyOptional()
  @IsString()
  @MaxLength(255)
  @IsOptional()
  note?: string;
}

export class ListQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  page = 1;

  @ApiPropertyOptional({ default: 25 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @IsOptional()
  limit = 25;

  @SearchTerm()
  search?: string;

  @ApiPropertyOptional({ description: 'batches: received | processed | partial | failed. runs: a run status. conflicts: a conflict status.' })
  @IsString()
  @MaxLength(30)
  @IsOptional()
  status?: string;

  @ApiPropertyOptional({ description: 'Business-operations batch / conflict lists: limit to one source.' })
  @Type(() => Number)
  @IsInt()
  @IsOptional()
  sourceId?: number;

  @ApiPropertyOptional({ description: 'Batch lists: limit to the sources of one type — the adapter key (as in GET /reading-sources/adapters, e.g. "rest_pull"). Optional; without it every type is listed.' })
  @IsString()
  @MaxLength(60)
  @IsOptional()
  sourceType?: string;
}

export class ExpectedQueryDto {
  @ApiPropertyOptional({ example: '2026-11-19', description: 'The reading date; default today in the source zone.' })
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsOptional()
  date?: string;
}

export class ResolveConflictDto {
  @ApiProperty({ enum: ['keep_existing', 'use_incoming'] })
  @IsIn(['keep_existing', 'use_incoming'])
  decision!: 'keep_existing' | 'use_incoming';

  @ApiProperty({ description: 'Why — kept on the conflict and, for use_incoming, on the corrected reading (at least 10 characters).' })
  @IsString()
  @MinLength(10)
  @MaxLength(500)
  note!: string;
}

export { ConflictStatus };
