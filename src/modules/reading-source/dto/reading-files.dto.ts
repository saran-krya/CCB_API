import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { SearchTerm } from '../../../common/dto/search-term.decorator';

/**
 * What a received item can be — one vocabulary across every kind of source. `missing` is not a status of a file: it is a record that a delivery was EXPECTED and never arrived
 * (only the SFTP file log keeps those today), so it is always shown apart from the received ones.
 */
export const FILE_RECORD_STATUSES = ['received', 'processed', 'partial', 'failed', 'duplicate', 'missing'] as const;
export type FileRecordStatus = (typeof FILE_RECORD_STATUSES)[number];

const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/** The query of the Files list (GET /reading-operations/files). */
export class FilesQueryDto {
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

  @ApiPropertyOptional({ enum: FILE_RECORD_STATUSES })
  @IsIn(FILE_RECORD_STATUSES as unknown as string[])
  @IsOptional()
  status?: FileRecordStatus;

  @SearchTerm('File name, batch key, event reference or DTU contains this text. Every word must match.')
  search?: string;

  @ApiPropertyOptional({ description: 'Only the sources of this type — the adapter key (GET /reading-sources/adapters, e.g. "rest_pull" or "sftp").' })
  @IsString()
  @MaxLength(60)
  @IsOptional()
  sourceType?: string;

  @ApiPropertyOptional({ description: 'Only this source.' })
  @Type(() => Number)
  @IsInt()
  @IsOptional()
  sourceId?: number;

  @ApiPropertyOptional({ example: '2026-11-21', description: 'The day the file / payload was received (the SFTP date).' })
  @Matches(DATE_REGEX, { message: 'receivedDate must be a YYYY-MM-DD date' })
  @IsOptional()
  receivedDate?: string;

  @ApiPropertyOptional({ example: '2026-11-20', description: 'The meter-reading date parsed from the file name. Only records that carry one (the SFTP file log) can match.' })
  @Matches(DATE_REGEX, { message: 'readingDate must be a YYYY-MM-DD date' })
  @IsOptional()
  readingDate?: string;

  @ApiPropertyOptional({ description: 'Community id. Only records that carry one (the SFTP file log) can match.' })
  @Type(() => Number)
  @IsInt()
  @IsOptional()
  communityId?: number;

  @ApiPropertyOptional({ description: 'Property name contains this text. Only records that carry one (the SFTP file log) can match.' })
  @IsString()
  @MaxLength(100)
  @IsOptional()
  property?: string;
}
