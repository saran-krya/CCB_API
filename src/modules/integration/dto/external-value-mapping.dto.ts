import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { METER_LOV_FIELDS } from '../../meter/meter-origin.constants';
import { VALUE_MAPPING_ENTITY_TYPES, ValueMappingEntityType } from '../entities/external-value-mapping.entity';

/** The meter fields whose values are list values — the only fields a value mapping can be configured for. */
export const VALUE_MAPPING_FIELDS: readonly string[] = METER_LOV_FIELDS.map((entry) => entry.field);

const trimmed = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const toBoolean = ({ value }: { value: unknown }) => (value === 'true' || value === true ? true : value === 'false' || value === false ? false : undefined);

/** POST /integration-sources/:id/value-mappings — states what one external word means in CCB. */
export class CreateValueMappingDto {
  @ApiProperty({ enum: VALUE_MAPPING_ENTITY_TYPES })
  @IsIn(VALUE_MAPPING_ENTITY_TYPES as readonly string[])
  entityType!: ValueMappingEntityType;

  @ApiProperty({ enum: VALUE_MAPPING_FIELDS, description: 'The meter field the word belongs to.' })
  @IsIn(VALUE_MAPPING_FIELDS)
  fieldName!: string;

  @ApiProperty({ description: 'The word exactly as the source sends it, e.g. "BTU".' })
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  externalValue!: string;

  @ApiPropertyOptional({ description: 'The CCB list the code belongs to. Fixed by the field; when sent it must be that list.' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  lovCategory?: string;

  @ApiProperty({ description: 'The code of an existing, active value of that CCB list. A value that is not on the list is refused — a mapping never adds one.' })
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  lovCode!: string;

  @ApiPropertyOptional({ description: 'Default true. A mapping that is not active is kept on file and not used.' })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

/** PATCH /integration-sources/:id/value-mappings/:mappingId — the word, the field and the entity type are the mapping's identity and never change (delete it and add another). */
export class UpdateValueMappingDto {
  @ApiPropertyOptional({ description: 'The code of an existing, active value of the mapping\'s CCB list.' })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  lovCode?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class ListValueMappingsQueryDto {
  @ApiPropertyOptional({ enum: VALUE_MAPPING_ENTITY_TYPES })
  @IsOptional()
  @IsIn(VALUE_MAPPING_ENTITY_TYPES as readonly string[])
  entityType?: ValueMappingEntityType;

  @ApiPropertyOptional({ enum: VALUE_MAPPING_FIELDS })
  @IsOptional()
  @IsIn(VALUE_MAPPING_FIELDS)
  fieldName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  isActive?: boolean;
}

export class ListValueIssuesQueryDto {
  @ApiPropertyOptional({ enum: VALUE_MAPPING_ENTITY_TYPES })
  @IsOptional()
  @IsIn(VALUE_MAPPING_ENTITY_TYPES as readonly string[])
  entityType?: ValueMappingEntityType;

  @ApiPropertyOptional({ enum: VALUE_MAPPING_FIELDS })
  @IsOptional()
  @IsIn(VALUE_MAPPING_FIELDS)
  fieldName?: string;
}

export class ValueMappingResponseDto {
  @ApiProperty() id!: number;
  @ApiProperty() sourceId!: number;
  @ApiProperty({ enum: VALUE_MAPPING_ENTITY_TYPES }) entityType!: ValueMappingEntityType;
  @ApiProperty() fieldName!: string;
  @ApiProperty({ description: 'What the field is called on screen, e.g. "Meter type".' }) fieldLabel!: string;
  @ApiProperty() externalValue!: string;
  @ApiProperty() lovCategory!: string;
  @ApiProperty() lovCode!: string;
  @ApiPropertyOptional({ description: 'The label of the list value the code belongs to; null when the list no longer has it.' }) lovLabel!: string | null;
  @ApiProperty({ description: 'The code is an ACTIVE value of its list right now. When false the mapping cannot be applied until the list value is reactivated or the mapping is changed.' }) lovCodeActive!: boolean;
  @ApiProperty() isActive!: boolean;
  @ApiProperty() createdAt!: string;
  @ApiProperty() updatedAt!: string;
}

/** The result of saving a mapping: the mapping, and what saving it cleared from the list of unresolved words. */
export class SaveValueMappingResponseDto extends ValueMappingResponseDto {
  @ApiProperty({ description: 'Times the word had been met unresolved before this mapping was saved (the issue row is removed). The records that failed because of it are in the retry queue: retry failed records to bring them in.' })
  clearedOccurrences!: number;
}

export class ValueIssueResponseDto {
  @ApiProperty() id!: number;
  @ApiProperty() sourceId!: number;
  @ApiProperty({ enum: VALUE_MAPPING_ENTITY_TYPES }) entityType!: ValueMappingEntityType;
  @ApiProperty() fieldName!: string;
  @ApiProperty() fieldLabel!: string;
  @ApiProperty({ description: 'The CCB list the field takes its values from.' }) lovCategory!: string;
  @ApiProperty() externalValue!: string;
  @ApiProperty({ enum: ['unmapped', 'inactive_mapping', 'invalid_code'] }) reason!: string;
  @ApiProperty() message!: string;
  @ApiProperty() occurrences!: number;
  @ApiProperty() firstSeenAt!: string;
  @ApiProperty() lastSeenAt!: string;
  @ApiPropertyOptional() lastExternalId!: string | null;
}
