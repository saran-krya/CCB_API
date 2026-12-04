import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsNotEmpty, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { ReplacementMappingStatus } from '../../reading-ingestion/entities/meter-replacement-mapping.entity';

export class ReplacementMappingQueryDto extends BasePaginationDto {
  @ApiPropertyOptional({ enum: Object.values(ReplacementMappingStatus) })
  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsIn(Object.values(ReplacementMappingStatus))
  status?: ReplacementMappingStatus;

  @ApiPropertyOptional({ description: 'Only the replacements concerning this reading source.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sourceId?: number;

  @ApiPropertyOptional({ description: 'Only the replacements where this sub meter was the old or the new meter.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  subMeterId?: number;
}

export class MapReplacementDto {
  @ApiProperty({ description: 'The identifier the source uses for the NEW device. Valid from the replacement date; refused when another meter holds it.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  externalId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  note?: string;
}

export class NotRequiredReplacementDto {
  @ApiProperty({ description: 'Why this source needs no identifier for the new meter.' })
  @IsString()
  @IsNotEmpty()
  @MinLength(5)
  @MaxLength(255)
  reason!: string;
}
