import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ProviderStatus } from '../entities/provider.entity';
import { ProviderRole } from '../entities/provider-role.entity';

export class ProviderListDto {
  @ApiProperty() id!: number;
  @ApiProperty() name!: string;
  @ApiProperty() code!: string;
  @ApiPropertyOptional() businessCode!: string | null;
  @ApiProperty({ enum: ProviderRole, isArray: true }) roles!: ProviderRole[];
  @ApiProperty({ enum: ProviderStatus }) status!: ProviderStatus;
  @ApiProperty({ description: 'ISO-8601 date string' }) createdDate!: string;
}

export class ProviderDetailDto {
  @ApiProperty() id!: number;
  @ApiProperty() name!: string;
  @ApiProperty() code!: string;
  @ApiPropertyOptional() businessCode!: string | null;
  @ApiProperty({ enum: ProviderRole, isArray: true }) roles!: ProviderRole[];
  @ApiProperty({ enum: ProviderStatus }) status!: ProviderStatus;
  @ApiPropertyOptional() description!: string | null;
  @ApiPropertyOptional() address!: string | null;
  @ApiPropertyOptional() city!: string | null;
  @ApiPropertyOptional() country!: string | null;
  @ApiPropertyOptional() contactPerson!: string | null;
  @ApiPropertyOptional() contactEmail!: string | null;
  @ApiPropertyOptional() contactPhone!: string | null;
  @ApiPropertyOptional() registrationNumber!: string | null;
  @ApiPropertyOptional() trn!: string | null;
  @ApiProperty({ description: 'ISO-8601 date string' }) createdDate!: string;
}
