import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ProviderRole } from '../entities/provider-role.entity';
import { ProviderAssignmentStatus } from '../entities/provider-assignment.entity';

export class ProviderAssignmentDto {
  @ApiProperty() id!: number;
  @ApiProperty() providerId!: number;
  @ApiProperty() providerName!: string;
  @ApiProperty({ enum: ProviderRole }) role!: ProviderRole;
  @ApiProperty() communityId!: number;
  @ApiProperty() communityName!: string;
  @ApiPropertyOptional() propertyId!: number | null;
  @ApiPropertyOptional() propertyName!: string | null;
  @ApiProperty({ enum: ProviderAssignmentStatus }) status!: ProviderAssignmentStatus;
  @ApiProperty() effectiveFrom!: string;
  @ApiPropertyOptional() effectiveTo!: string | null;
  @ApiPropertyOptional() notes!: string | null;
  @ApiProperty({ description: 'ISO-8601 date string' }) createdDate!: string;
}

export class ResolvedProviderDto {
  @ApiProperty() providerId!: number;
  @ApiProperty() providerName!: string;
  @ApiProperty() providerCode!: string;
  @ApiProperty({ enum: ['property', 'community'], description: 'Which scope level the resolution matched' })
  resolvedAt!: 'property' | 'community';
}
