import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { Equals, IsDateString, IsInt, IsOptional, IsString, Matches, MaxLength, Min } from 'class-validator';
import { OccupancyStatus } from '../entities/unit.entity';
import { OccupancyEventType } from '../entities/unit-occupancy-event.entity';

/**
 * Confirming a move-in or a move-out. `confirmed` must be the literal `true`: the request is a statement that a person has checked the fact and is taking responsibility for it, not a click that flips a flag.
 * A customer can be named but never has to be; when named, the customer must already be linked to the unit — linking is a separate step and never changes occupancy by itself.
 */
export class ConfirmOccupancyDto {
  @ApiProperty({ example: true, description: 'Must be the JSON value true: the person confirms the move happened.' })
  // The raw value, not implicit-conversion output: the global ValidationPipe converts a boolean property with `Boolean(value)`, which makes the TEXT "false" (and "yes", and the number 1) `true` — and a confirmation
  // that "false" can satisfy is no confirmation. Only the literal `true` passes.
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key])
  @Equals(true, { message: 'Confirm the move to continue.' })
  confirmed!: boolean;

  @ApiProperty({ example: '2026-11-29', description: 'The day the move happened (YYYY-MM-DD, not in the future).' })
  @IsDateString({ strict: true }, { message: 'effectiveDate must be a calendar date (YYYY-MM-DD).' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'effectiveDate must be a calendar date (YYYY-MM-DD).' })
  effectiveDate!: string;

  @ApiPropertyOptional({ example: 12, description: 'The customer the move concerns. Must be linked to the unit.' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  customerId?: number;

  @ApiPropertyOptional({ example: 'Keys handed over at the front desk.' })
  @IsString()
  @MaxLength(500)
  @IsOptional()
  notes?: string;
}

export class UnitOccupancyEventDto {
  @ApiProperty() id!: number;
  @ApiProperty() unitId!: number;
  @ApiProperty({ enum: OccupancyEventType }) eventType!: OccupancyEventType;
  @ApiProperty({ description: 'The day the move happened (YYYY-MM-DD).' }) effectiveDate!: string;
  @ApiPropertyOptional() customerId!: number | null;
  @ApiPropertyOptional() customerName!: string | null;
  @ApiProperty({ enum: OccupancyStatus }) previousStatus!: OccupancyStatus;
  @ApiProperty({ enum: OccupancyStatus }) newStatus!: OccupancyStatus;
  @ApiPropertyOptional() notes!: string | null;
  @ApiPropertyOptional() confirmedById!: number | null;
  @ApiPropertyOptional() confirmedByName!: string | null;
  @ApiProperty({ description: 'When the confirmation was recorded (ISO-8601).' }) confirmedAt!: string;
}
