import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PhaseStatus } from '../entities/phase.entity';

export class PhaseListDto {
  @ApiProperty() id!: number;
  @ApiProperty() name!: string;
  @ApiProperty() code!: string;
  @ApiPropertyOptional() businessCode!: string | null;
  @ApiProperty() developmentId!: number;
  @ApiProperty() developmentName!: string;
  @ApiProperty() communityId!: number;
  @ApiProperty() totalProperties!: number;
  @ApiProperty({ enum: PhaseStatus }) status!: PhaseStatus;
  @ApiProperty({ description: 'ISO-8601 date string' }) createdDate!: string;
}

export class PhasePropertyDto {
  @ApiProperty() id!: number;
  @ApiProperty() name!: string;
  @ApiProperty() code!: string;
  @ApiProperty() status!: string;
}

export class PhaseDetailDto {
  @ApiProperty() id!: number;
  @ApiProperty() name!: string;
  @ApiProperty() code!: string;
  @ApiPropertyOptional() businessCode!: string | null;
  @ApiProperty() developmentId!: number;
  @ApiProperty() developmentName!: string;
  @ApiProperty() communityId!: number;
  @ApiProperty({ enum: PhaseStatus }) status!: PhaseStatus;
  @ApiPropertyOptional() description!: string | null;
  @ApiProperty({ description: 'ISO-8601 date string' }) createdDate!: string;
  @ApiProperty() totalProperties!: number;
  @ApiProperty({ type: () => [PhasePropertyDto] }) properties!: PhasePropertyDto[];
}
