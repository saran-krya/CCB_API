import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsObject, IsOptional, IsString, MaxLength, Min, MinLength } from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';
import {
  APPLY_MODE,
  ApplyMode,
  MAPPING_OUTCOME_VALUES,
  MAPPING_STATUS_VALUES,
  MappingOutcome,
  MappingStatus,
  MAX_DECISION_REASON_LENGTH,
  MIN_DECISION_REASON_LENGTH,
} from '../meter-asset-mapping.constants';

const APPLY_MODES = Object.values(APPLY_MODE);
const blankToUndefined = ({ value }: { value: unknown }) => (value === '' ? undefined : value);

/** The columns of the provider's file for the logical fields. A field left out is looked for under its own name; an empty text says the file has no such column. */
export class FieldMappingDto {
  @ApiPropertyOptional({ description: 'Column that holds the METER provider\'s master meter identifier.' }) @IsOptional() @IsString() @MaxLength(200) masterMeterReference?: string;
  @ApiPropertyOptional({ description: 'Column that holds the MASTER-DATA provider\'s property code.' }) @IsOptional() @IsString() @MaxLength(200) propertyReference?: string;
  @ApiPropertyOptional({ description: 'Column that holds the METER provider\'s sub meter identifier.' }) @IsOptional() @IsString() @MaxLength(200) subMeterReference?: string;
  @ApiPropertyOptional({ description: 'Column that holds the MASTER-DATA provider\'s unit code.' }) @IsOptional() @IsString() @MaxLength(200) unitReference?: string;
  @ApiPropertyOptional({ description: 'Column that holds the provider\'s own id of the mapping row (optional).' }) @IsOptional() @IsString() @MaxLength(200) mappingReference?: string;
}

/** Multipart form fields of a file import (everything arrives as text). */
export class ImportFileDto {
  @ApiProperty({ description: 'The integration source of the METER provider (Company B): its master meters and sub meters are what the file\'s meter references name.' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  meterSourceId!: number;

  @ApiProperty({ description: 'The integration source of the MASTER-DATA provider (Company A): its properties and units are what the file\'s property and unit references name.' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  masterDataSourceId!: number;

  @ApiPropertyOptional({ description: 'The provider\'s column names for the logical fields, as JSON text ({"subMeterReference":"MeterNo", …}). Omitted: each field is looked for under its own name.' })
  @IsOptional()
  @IsString()
  @MaxLength(5_000)
  fieldMapping?: string;

  @ApiPropertyOptional({ enum: APPLY_MODES, default: APPLY_MODE.AUTO, description: 'auto: the matched mappings are made by the import. review: they wait for a person\'s approval.' })
  @IsOptional()
  @Transform(blankToUndefined)
  @IsIn(APPLY_MODES)
  applyMode?: ApplyMode;

  @ApiPropertyOptional({ description: 'true: read, match and report — write nothing (the preview).' })
  // read the text as it was SENT: the application's implicit conversion would already have turned "false" into true
  @Transform(({ obj, key }: { obj: Record<string, unknown>; key: string }) => obj[key] === true || obj[key] === 'true')
  @IsBoolean()
  @IsOptional()
  dryRun?: boolean;
}

/** Records posted as JSON (the API channel). A JSON body is limited to 100 KB: a bigger list goes in as a file. */
export class ImportRecordsDto {
  @ApiProperty() @Type(() => Number) @IsInt() @Min(1) meterSourceId!: number;
  @ApiProperty() @Type(() => Number) @IsInt() @Min(1) masterDataSourceId!: number;

  @ApiPropertyOptional({ type: FieldMappingDto })
  @IsOptional()
  @IsObject()
  fieldMapping?: Record<string, string>;

  @ApiPropertyOptional({ enum: APPLY_MODES, default: APPLY_MODE.AUTO })
  @IsOptional()
  @IsIn(APPLY_MODES)
  applyMode?: ApplyMode;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  @ApiProperty({ description: 'One flat object per mapping row, in whatever shape the provider uses; the field mapping says where each field is.' })
  // the elements stay plain objects: without this the application's implicit conversion would try to turn each of them into something else
  @Type(() => Object)
  @IsArray()
  @ArrayMaxSize(2000)
  @IsObject({ each: true })
  records!: Array<Record<string, unknown>>;
}

export class MappingSummaryQueryDto {
  @ApiPropertyOptional({ description: 'Only the mappings of this meter provider.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  meterSourceId?: number;
}

export class MappingFieldMappingQueryDto {
  @ApiProperty({ description: 'The meter provider whose last-used field mapping is wanted.' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  meterSourceId!: number;
}

export class ImportListQueryDto extends BasePaginationDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  meterSourceId?: number;

  @SortableBy(['createdAt'] as const)
  override sortBy?: string;
}

export const MAPPING_RECORD_SORT_COLUMNS = ['lastSeenAt', 'outcome', 'status', 'verifiedAt', 'rowRef'] as const;

/** What a row is about: which of the three relationships it names (a row naming several is found under each). */
export const MAPPING_ROW_RELATIONSHIPS = ['master_property', 'sub_unit', 'sub_master'] as const;
export type MappingRowRelationship = (typeof MAPPING_ROW_RELATIONSHIPS)[number];

export class MappingRecordQueryDto extends BasePaginationDto {
  @ApiPropertyOptional({ enum: MAPPING_ROW_RELATIONSHIPS, description: 'Only the rows that name this relationship: master meter → property, sub meter → unit, or sub meter → master meter.' })
  @IsOptional()
  @Transform(blankToUndefined)
  @IsIn(MAPPING_ROW_RELATIONSHIPS)
  relationship?: MappingRowRelationship;

  @ApiPropertyOptional({ enum: MAPPING_OUTCOME_VALUES })
  @IsOptional()
  @Transform(blankToUndefined)
  @IsIn(MAPPING_OUTCOME_VALUES)
  outcome?: MappingOutcome;

  @ApiPropertyOptional({ enum: MAPPING_STATUS_VALUES, description: 'pending_review = the open exceptions.' })
  @IsOptional()
  @Transform(blankToUndefined)
  @IsIn(MAPPING_STATUS_VALUES)
  status?: MappingStatus;

  @ApiPropertyOptional({ description: 'Only the mappings the meter provider\'s file named.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  meterSourceId?: number;

  @ApiPropertyOptional({ description: 'Only the mappings the master-data provider\'s identifiers named.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  masterDataSourceId?: number;

  @ApiPropertyOptional({ description: 'Only the mappings this import last touched.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  importId?: number;

  @SortableBy(MAPPING_RECORD_SORT_COLUMNS)
  override sortBy?: string;
}

export const RESOLVABLE_REFERENCES = ['masterMeter', 'property', 'subMeter', 'unit'] as const;
export type ResolvableReference = (typeof RESOLVABLE_REFERENCES)[number];

export class ResolveReferenceDto {
  @ApiProperty({ enum: RESOLVABLE_REFERENCES, description: 'Which reference of the row the chosen record stands for.' })
  @IsIn(RESOLVABLE_REFERENCES)
  reference!: ResolvableReference;

  @ApiProperty({ description: 'The CCB record (master meter, property, sub meter or unit — as `reference` says) that the provider\'s reference means.' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  entityId!: number;

  @ApiProperty({ description: 'Why this record is the right one.' })
  @IsString()
  @IsNotEmpty()
  @MinLength(MIN_DECISION_REASON_LENGTH)
  @MaxLength(MAX_DECISION_REASON_LENGTH)
  reason!: string;
}

export class CandidateQueryDto {
  @ApiProperty({ enum: RESOLVABLE_REFERENCES, description: 'Which kind of CCB record to look for.' })
  @IsIn(RESOLVABLE_REFERENCES)
  reference!: ResolvableReference;

  @ApiProperty({ description: 'What the person typed: a name, a code, a serial number, a unit number (2 to 100 characters).' })
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  search!: string;

  @ApiPropertyOptional({ description: 'Units and meters only: narrow to one property.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  propertyId?: number;
}

export class ApproveMappingDto {
  @ApiPropertyOptional({ description: 'A note for the audit trail.' })
  @IsOptional()
  @IsString()
  @MaxLength(MAX_DECISION_REASON_LENGTH)
  reason?: string;
}

export class RejectMappingDto {
  @ApiProperty({ description: 'Why the provider\'s mapping is refused.' })
  @IsString()
  @IsNotEmpty()
  @MinLength(MIN_DECISION_REASON_LENGTH)
  @MaxLength(MAX_DECISION_REASON_LENGTH)
  reason!: string;
}

export class RetryMappingsDto {
  @ApiPropertyOptional({ description: 'Retry the open exceptions of this meter provider only.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  meterSourceId?: number;

  @ApiPropertyOptional({ description: 'Retry the open exceptions this import last touched only.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  importId?: number;
}
