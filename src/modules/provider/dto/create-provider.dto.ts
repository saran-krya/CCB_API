import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { ProviderStatus } from '../entities/provider.entity';
import { ProviderRole } from '../entities/provider-role.entity';

export class CreateProviderDto {
  @ApiProperty({ example: 'Emirates District Cooling LLC' })
  @IsString()
  @MaxLength(160)
  name!: string;

  @ApiProperty({ example: 'EDC' })
  @IsString()
  @MaxLength(50)
  code!: string;

  @ApiProperty({ enum: ProviderRole, isArray: true, example: [ProviderRole.CSP] })
  @IsArray()
  @ArrayMinSize(1, { message: 'A provider must hold at least one role (CSP and/or BSP)' })
  @ArrayUnique()
  @IsEnum(ProviderRole, { each: true })
  roles!: ProviderRole[];

  @ApiPropertyOptional({ enum: ProviderStatus, default: ProviderStatus.ACTIVE })
  @IsEnum(ProviderStatus)
  @IsOptional()
  status?: ProviderStatus;

  @ApiPropertyOptional()
  @IsString()
  @IsOptional()
  description?: string;

  @ApiPropertyOptional()
  @IsString()
  @MaxLength(255)
  @IsOptional()
  address?: string;

  @ApiPropertyOptional()
  @IsString()
  @MaxLength(100)
  @IsOptional()
  city?: string;

  @ApiPropertyOptional({ default: 'UAE' })
  @IsString()
  @MaxLength(100)
  @IsOptional()
  country?: string;

  @ApiPropertyOptional()
  @IsString()
  @MaxLength(160)
  @IsOptional()
  contactPerson?: string;

  @ApiPropertyOptional()
  @IsString()
  @MaxLength(160)
  @IsOptional()
  contactEmail?: string;

  @ApiPropertyOptional()
  @IsString()
  @MaxLength(30)
  @IsOptional()
  contactPhone?: string;

  @ApiPropertyOptional()
  @IsString()
  @MaxLength(60)
  @IsOptional()
  registrationNumber?: string;

  @ApiPropertyOptional()
  @IsString()
  @MaxLength(20)
  @IsOptional()
  trn?: string;
}

export class UpdateProviderDto extends PartialType(CreateProviderDto) {}

export class UpdateProviderStatusDto {
  @ApiProperty({ enum: ProviderStatus })
  @IsEnum(ProviderStatus)
  status!: ProviderStatus;
}

export class ProviderQueryDto extends BasePaginationDto {
  @ApiPropertyOptional({ enum: ProviderStatus })
  @IsEnum(ProviderStatus)
  @IsOptional()
  status?: ProviderStatus;

  @ApiPropertyOptional({ enum: ProviderRole, description: 'Filter to providers holding this role' })
  @IsEnum(ProviderRole)
  @IsOptional()
  role?: ProviderRole;
}
