import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Min,
} from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { ProviderRole } from '../entities/provider-role.entity';
import { ProviderAssignmentStatus } from '../entities/provider-assignment.entity';

export class CreateProviderAssignmentDto {
  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  providerId!: number;

  @ApiProperty({ enum: ProviderRole })
  @IsEnum(ProviderRole)
  role!: ProviderRole;

  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  communityId!: number;

  @ApiPropertyOptional({ example: 1, description: 'Omit for a community-wide assignment; set for a single-Property override' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  propertyId?: number;

  @ApiProperty({ example: '2026-01-01' })
  @IsDateString()
  effectiveFrom!: string;

  @ApiPropertyOptional({ example: '2026-12-31', description: 'Omit for an open-ended assignment' })
  @IsDateString()
  @IsOptional()
  effectiveTo?: string;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  notes?: string;
}

export class UpdateProviderAssignmentDto extends PartialType(CreateProviderAssignmentDto) {}

export class UpdateProviderAssignmentStatusDto {
  @ApiProperty({ enum: ProviderAssignmentStatus })
  @IsEnum(ProviderAssignmentStatus)
  status!: ProviderAssignmentStatus;
}

export class ProviderAssignmentQueryDto extends BasePaginationDto {
  @ApiPropertyOptional({ enum: ProviderRole })
  @IsEnum(ProviderRole)
  @IsOptional()
  role?: ProviderRole;

  @ApiPropertyOptional({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  communityId?: number;

  @ApiPropertyOptional({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  propertyId?: number;

  @ApiPropertyOptional({ enum: ProviderAssignmentStatus })
  @IsEnum(ProviderAssignmentStatus)
  @IsOptional()
  status?: ProviderAssignmentStatus;
}
