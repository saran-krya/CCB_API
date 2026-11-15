import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Min, MaxLength } from 'class-validator';
import { CoolingServiceAgreementStatus } from '../entities/cooling-service-agreement.entity';
import { CoolingServiceAgreementAction } from '../entities/cooling-service-agreement-history.entity';

export class CreateCoolingServiceAgreementDto {
  @ApiProperty({ example: 42 })
  @IsInt()
  unitId!: number;

  @ApiPropertyOptional()
  @IsString()
  @MaxLength(1000)
  @IsOptional()
  comments?: string;
}

export class FindCoolingServiceAgreementQueryDto {
  @ApiProperty({ example: 42 })
  @IsInt()
  @Min(1)
  @Type(() => Number)
  unitId!: number;
}

/** Shared body for every transition endpoint (activate/suspend/resume/terminate) — each is a plain manual
 *  admin action with no business-rule payload beyond an optional free-text note. */
export class CoolingServiceAgreementActionDto {
  @ApiPropertyOptional()
  @IsString()
  @MaxLength(1000)
  @IsOptional()
  comments?: string;
}

export class CoolingServiceAgreementResponseDto {
  @ApiProperty() id!: number;
  @ApiProperty() unitId!: number;
  @ApiProperty({ enum: CoolingServiceAgreementStatus }) status!: CoolingServiceAgreementStatus;
  @ApiPropertyOptional() activatedAt?: string | null;
  @ApiPropertyOptional() suspendedAt?: string | null;
  @ApiPropertyOptional() terminatedAt?: string | null;
  @ApiProperty() createdAt!: string;
  @ApiProperty() updatedAt!: string;
}

export class CoolingServiceAgreementHistoryResponseDto {
  @ApiProperty() id!: number;
  @ApiProperty() agreementId!: number;
  @ApiProperty({ enum: CoolingServiceAgreementAction }) actionType!: CoolingServiceAgreementAction;
  @ApiPropertyOptional() performedBy?: number | null;
  @ApiPropertyOptional() actorType?: 'user' | 'system' | null;
  @ApiProperty() performedAt!: string;
  @ApiPropertyOptional() comments?: string | null;
}

/** One flagged unit: its cooling-service agreement is still ACTIVE, but an external sync has since moved
 *  its master `Unit.status` away from ACTIVE -- surfaced for a human admin to review and manually
 *  suspend/terminate if appropriate. Never auto-resolved (see CoolingServiceService.getMismatchReport). */
export class CoolingServiceMismatchDto {
  @ApiProperty() unitId!: number;
  @ApiProperty() unitNumber!: string;
  @ApiProperty() propertyId!: number;
  @ApiProperty() unitStatus!: string;
  @ApiProperty() agreementId!: number;
  @ApiProperty({ enum: CoolingServiceAgreementStatus }) agreementStatus!: CoolingServiceAgreementStatus;
}
