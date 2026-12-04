import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { SearchTerm } from '../../../common/dto/search-term.decorator';

/** Multipart form fields of a file import (everything arrives as text). */
export class ImportFileDto {
  @ApiProperty({ description: 'The reading source the provider\'s meters belong to.' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  sourceId!: number;

  @ApiProperty({ description: 'The field mapping and matching rules, as JSON text (see GET /meter-master/mapping for the shape).' })
  @IsString()
  @MaxLength(200_000)
  mapping!: string;

  @ApiPropertyOptional({ description: 'true: read, match and report — write nothing.' })
  // read the text as it was SENT: the application's implicit conversion would already have turned "false" into true
  @Transform(({ obj, key }: { obj: Record<string, unknown>; key: string }) => obj[key] === true || obj[key] === 'true')
  @IsBoolean()
  @IsOptional()
  dryRun?: boolean;
}

/** Records posted as JSON (the API channel). The body of a JSON request is limited to 100 KB: bigger lists go in as a file. */
export class ImportRecordsDto {
  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  sourceId!: number;

  @ApiProperty({ description: 'The field mapping and matching rules (the format is always JSON for this channel).' })
  @IsObject()
  mapping!: Record<string, unknown>;

  @ApiProperty({ description: 'One object per provider meter, in whatever shape the provider uses; the mapping says where each field is.' })
  // the elements stay plain objects: without this the application's implicit conversion would try to turn each of them into something else
  @Type(() => Object)
  @IsArray()
  @ArrayMaxSize(2000)
  @IsObject({ each: true })
  records!: Array<Record<string, unknown>>;

  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  dryRun?: boolean;
}

export class SummaryQueryDto {
  @ApiPropertyOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  sourceId?: number;
}

export class MappingQueryDto {
  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  sourceId!: number;
}

export class ImportListQueryDto extends SummaryQueryDto {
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
}

export class RecordListQueryDto extends ImportListQueryDto {
  @ApiPropertyOptional({ description: 'The import the records were last seen in.' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  importId?: number;

  @ApiPropertyOptional({ description: 'Comma-separated: mapped, pending_review, rejected.' })
  @IsString()
  @MaxLength(100)
  @IsOptional()
  status?: string;

  @ApiPropertyOptional({ description: 'Comma-separated exception types.' })
  @IsString()
  @MaxLength(300)
  @IsOptional()
  exceptionType?: string;

  @ApiPropertyOptional({ description: 'auto, existing or manual.' })
  @IsIn(['auto', 'existing', 'manual'])
  @IsOptional()
  resolution?: string;

  @SearchTerm()
  search?: string;
}

export class ResolveRecordDto {
  @ApiProperty({ enum: ['map', 'reject'] })
  @IsIn(['map', 'reject'])
  action!: 'map' | 'reject';

  @ApiPropertyOptional({ description: 'map: the CCB sub meter the provider\'s identifier belongs to.' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  subMeterId?: number;

  @ApiPropertyOptional({ description: 'map: replace the identifier\'s current mapping to another meter (closed, never deleted).' })
  @IsBoolean()
  @IsOptional()
  supersede?: boolean;

  @ApiProperty({ description: 'Why — at least 5 characters. Kept with the decision and in the audit trail.' })
  @IsString()
  @MaxLength(500)
  reason!: string;
}

export class RematchDto {
  @ApiPropertyOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  sourceId?: number;

  @ApiPropertyOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  importId?: number;

  @ApiPropertyOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsInt({ each: true })
  @IsOptional()
  recordIds?: number[];
}

export class MeterSearchQueryDto {
  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  sourceId!: number;

  @ApiProperty({ description: 'Part of a sub meter code, serial number or M-Bus address (2+ characters).' })
  @IsString()
  @MaxLength(100)
  search!: string;
}
