import { ApiProperty } from '@nestjs/swagger';
import { IsEnum } from 'class-validator';
import { CspAssignmentMode } from '../entities/csp-assignment-settings.entity';

export class UpdateCspAssignmentSettingsDto {
  @ApiProperty({ enum: CspAssignmentMode })
  @IsEnum(CspAssignmentMode)
  mode!: CspAssignmentMode;
}

export class CspAssignmentSettingsView {
  @ApiProperty({ enum: CspAssignmentMode }) mode!: CspAssignmentMode;
  @ApiProperty({ nullable: true }) updatedAt!: string | null;
  @ApiProperty({ nullable: true }) updatedBy!: number | null;
}
