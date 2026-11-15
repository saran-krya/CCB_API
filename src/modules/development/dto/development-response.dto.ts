import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { DevelopmentStatus } from '../entities/development.entity';

export class DevelopmentListDto {
  @ApiProperty() id!: number;
  @ApiProperty() name!: string;
  @ApiProperty() code!: string;
  @ApiPropertyOptional() businessCode!: string | null;
  @ApiProperty() communityId!: number;
  @ApiProperty() communityName!: string;
  @ApiPropertyOptional() location!: string | null;
  @ApiProperty() totalPhases!: number;
  @ApiProperty({ enum: DevelopmentStatus }) status!: DevelopmentStatus;
  @ApiProperty({ description: 'ISO-8601 date string' }) createdDate!: string;
}

export class DevelopmentPhaseDto {
  @ApiProperty() id!: number;
  @ApiProperty() name!: string;
  @ApiProperty() code!: string;
  @ApiProperty() status!: string;
  @ApiProperty() totalProperties!: number;
}

export class DevelopmentDetailDto {
  @ApiProperty() id!: number;
  @ApiProperty() name!: string;
  @ApiProperty() code!: string;
  @ApiPropertyOptional() businessCode!: string | null;
  @ApiProperty() communityId!: number;
  @ApiProperty() communityName!: string;
  @ApiProperty({ enum: DevelopmentStatus }) status!: DevelopmentStatus;
  @ApiPropertyOptional() description!: string | null;
  @ApiPropertyOptional() location!: string | null;
  @ApiPropertyOptional() contactPerson!: string | null;
  @ApiPropertyOptional() contactEmail!: string | null;
  @ApiPropertyOptional() contactPhone!: string | null;
  @ApiProperty({ description: 'ISO-8601 date string' }) createdDate!: string;
  @ApiProperty() totalPhases!: number;
  @ApiProperty({ type: () => [DevelopmentPhaseDto] }) phases!: DevelopmentPhaseDto[];
}
