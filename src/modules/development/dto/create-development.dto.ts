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
import { DevelopmentStatus } from '../entities/development.entity';

export class CreateDevelopmentDto {
  @ApiProperty({ example: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  communityId!: number;

  @ApiProperty({ example: 'Azizi Rivera — North Development' })
  @IsString()
  @MaxLength(160)
  name!: string;

  @ApiProperty({ example: 'AZR-N' })
  @IsString()
  @MaxLength(50)
  code!: string;

  @ApiPropertyOptional({ enum: DevelopmentStatus, default: DevelopmentStatus.ACTIVE })
  @IsEnum(DevelopmentStatus)
  @IsOptional()
  status?: DevelopmentStatus;

  @ApiPropertyOptional({ example: 'The northern development of Azizi Rivera.' })
  @IsString()
  @IsOptional()
  description?: string;

  @ApiPropertyOptional({ example: 'Al Jadaf, Dubai' })
  @IsString()
  @MaxLength(255)
  @IsOptional()
  location?: string;

  @ApiPropertyOptional({ example: 'Ahmed Al Mansoori' })
  @IsString()
  @MaxLength(160)
  @IsOptional()
  contactPerson?: string;

  @ApiPropertyOptional({ example: 'ahmed@example.com' })
  @IsString()
  @MaxLength(160)
  @IsOptional()
  contactEmail?: string;

  @ApiPropertyOptional({ example: '+971501234567' })
  @IsString()
  @MaxLength(30)
  @IsOptional()
  contactPhone?: string;
}

// Deliberately excludes `status` — see UpdateCommunityDto's identical comment (create-community.dto.ts).
export class UpdateDevelopmentDto extends PartialType(OmitType(CreateDevelopmentDto, ['status'] as const)) {}

export class UpdateDevelopmentStatusDto {
  @ApiProperty({ enum: DevelopmentStatus })
  @IsEnum(DevelopmentStatus)
  status!: DevelopmentStatus;
}

export class DevelopmentQueryDto extends BasePaginationDto {
  @ApiPropertyOptional({ enum: DevelopmentStatus })
  @IsEnum(DevelopmentStatus)
  @IsOptional()
  status?: DevelopmentStatus;

  @ApiPropertyOptional({ example: '1' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  communityId?: number;
}
