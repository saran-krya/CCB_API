import { ApiProperty, ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { PhaseStatus } from '../entities/phase.entity';

export class CreatePhaseDto {
  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  developmentId!: number;

  @ApiProperty({ example: 'Phase 1' })
  @IsString()
  @MaxLength(160)
  name!: string;

  @ApiProperty({ example: 'AZR-N-P1' })
  @IsString()
  @MaxLength(50)
  code!: string;

  @ApiPropertyOptional({ enum: PhaseStatus, default: PhaseStatus.ACTIVE })
  @IsEnum(PhaseStatus)
  @IsOptional()
  status?: PhaseStatus;

  @ApiPropertyOptional({ example: 'First handover phase of the North Development.' })
  @IsString()
  @IsOptional()
  description?: string;
}

// Deliberately excludes `status` — see UpdateCommunityDto's identical comment (create-community.dto.ts).
export class UpdatePhaseDto extends PartialType(OmitType(CreatePhaseDto, ['status'] as const)) {}

export class UpdatePhaseStatusDto {
  @ApiProperty({ enum: PhaseStatus })
  @IsEnum(PhaseStatus)
  status!: PhaseStatus;
}

export class PhaseQueryDto extends BasePaginationDto {
  @ApiPropertyOptional({ enum: PhaseStatus })
  @IsEnum(PhaseStatus)
  @IsOptional()
  status?: PhaseStatus;

  @ApiPropertyOptional({ example: '1' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  developmentId?: number;
}
