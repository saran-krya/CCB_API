import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';
import { queryBoolean } from '../../../common/utils/query-boolean.transform';
import { ASSIGNMENT_END_REASON, ASSIGNMENT_NOTE_MAX_LENGTH, AssignmentEndReason, MAX_ASSIGNMENT_READING } from '../meter-assignment.constants';
import type { AliasSyncResult } from '../meter-alias-sync';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATE_MESSAGE = (field: string) => `${field} must be a date written YYYY-MM-DD`;
const READING_OPTIONS = { allowNaN: false, allowInfinity: false, maxDecimalPlaces: 4 } as const;

export class AssignMeterDto {
  @ApiProperty({ description: 'The unit this meter will measure (must belong to the meter\'s own property).' })
  @Type(() => Number)
  @IsInt()
  unitId!: number;

  @ApiPropertyOptional({ example: '2026-11-18', description: 'First day the meter measures the unit. Defaults to today; cannot be in the future.' })
  @IsOptional()
  @Matches(ISO_DATE, { message: ISO_DATE_MESSAGE('effectiveFrom') })
  effectiveFrom?: string;

  @ApiPropertyOptional({ description: 'The meter\'s reading when it was installed on the unit. Giving it also commissions the meter on the effective date.' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber(READING_OPTIONS)
  @Min(0)
  @Max(MAX_ASSIGNMENT_READING)
  initialReading?: number;

  @ApiPropertyOptional({ description: 'Why / how the meter was mapped (optional).' })
  @IsOptional()
  @IsString()
  @MaxLength(ASSIGNMENT_NOTE_MAX_LENGTH)
  notes?: string;
}

export class UnassignMeterDto {
  @ApiPropertyOptional({ example: '2026-11-18', description: 'The day the meter stops measuring the unit. Defaults to today; cannot be in the future.' })
  @IsOptional()
  @Matches(ISO_DATE, { message: ISO_DATE_MESSAGE('effectiveTo') })
  effectiveTo?: string;

  @ApiPropertyOptional({ description: 'The meter\'s last reading on the unit.' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber(READING_OPTIONS)
  @Min(0)
  @Max(MAX_ASSIGNMENT_READING)
  finalReading?: number;

  @ApiProperty({ description: 'Why the meter is being taken off the unit.' })
  @IsString()
  @IsNotEmpty()
  @MinLength(3)
  @MaxLength(ASSIGNMENT_NOTE_MAX_LENGTH)
  reason!: string;
}

/** The identifier a reading source uses for the NEW meter's device (its own id, which is not CCB's code). */
export class NewMeterIdentifierDto {
  @ApiProperty({ description: 'The meter reading source that knows the new device by this identifier.' })
  @Type(() => Number)
  @IsInt()
  sourceId!: number;

  @ApiProperty({ description: 'The identifier the source uses for the new device.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  externalId!: string;
}

export class ReplaceMeterDto {
  @ApiProperty({ description: 'The meter that takes over the unit: registered in inventory as stock (no unit), active, same property.' })
  @Type(() => Number)
  @IsInt()
  replacementSubMeterId!: number;

  @ApiPropertyOptional({ example: '2026-11-18', description: 'The day the replacement happened. Defaults to today; cannot be in the future.' })
  @IsOptional()
  @Matches(ISO_DATE, { message: ISO_DATE_MESSAGE('effectiveDate') })
  effectiveDate?: string;

  @ApiPropertyOptional({ description: 'The outgoing meter\'s last reading.' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber(READING_OPTIONS)
  @Min(0)
  @Max(MAX_ASSIGNMENT_READING)
  oldMeterFinalReading?: number;

  @ApiPropertyOptional({ description: 'The new meter\'s reading when it was installed. Giving it also commissions the new meter on the effective date.' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber(READING_OPTIONS)
  @Min(0)
  @Max(MAX_ASSIGNMENT_READING)
  newMeterInitialReading?: number;

  @ApiPropertyOptional({
    type: [NewMeterIdentifierDto],
    description:
      'The new device\'s identifier at each reading source that knew the old one (optional). The old meter\'s identifiers are closed on the replacement date either way; a source with no identifier given for the new meter gets a PENDING mapping task, and readings under the new device\'s id stay unlinked until it is mapped.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => NewMeterIdentifierDto)
  newMeterExternalIds?: NewMeterIdentifierDto[];

  @ApiProperty({ description: 'Why the meter is being replaced (fault, end of life, upgrade ...).' })
  @IsString()
  @IsNotEmpty()
  @MinLength(3)
  @MaxLength(ASSIGNMENT_NOTE_MAX_LENGTH)
  reason!: string;
}

export class CommissionMeterDto {
  @ApiProperty({ example: '2026-11-18', description: 'The day the meter was commissioned on its unit (not before it was mapped, not in the future).' })
  @Matches(ISO_DATE, { message: ISO_DATE_MESSAGE('commissionedOn') })
  commissionedOn!: string;

  @ApiProperty({ description: 'The meter\'s baseline reading at commissioning.' })
  @Type(() => Number)
  @IsNumber(READING_OPTIONS)
  @Min(0)
  @Max(MAX_ASSIGNMENT_READING)
  initialReading!: number;
}

/** The shortest explanation of where a recorded reading comes from: this figure decides a bill, so "ok" or "fix" is not enough. */
export const RECORDED_READING_REASON_MIN_LENGTH = 10;

export class RecordAssignmentReadingDto {
  @ApiPropertyOptional({
    description:
      'The meter\'s last reading when it came off the unit. Only FILLS A BLANK: an assignment that already has a final reading is refused (409), never overwritten. ' +
      'Must be at least the opening reading and any reading the meter gave while it measured the unit, and at most the first reading it gave afterwards.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber(READING_OPTIONS)
  @Min(0)
  @Max(MAX_ASSIGNMENT_READING)
  finalReading?: number;

  @ApiPropertyOptional({
    description:
      'The meter\'s reading when it took the unit over. Only FILLS A BLANK (409 if one is recorded). Must be at most the final reading and the first reading the meter gave on the unit. ' +
      'Also records the commissioning date (the day the assignment started) when there is none.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber(READING_OPTIONS)
  @Min(0)
  @Max(MAX_ASSIGNMENT_READING)
  initialReading?: number;

  @ApiProperty({ description: 'Where the figure comes from and why it is recorded now (a photo of the meter, a technician\'s visit report ...). Kept in the audit trail with who and when.' })
  @IsString()
  @IsNotEmpty()
  @MinLength(RECORDED_READING_REASON_MIN_LENGTH)
  @MaxLength(ASSIGNMENT_NOTE_MAX_LENGTH)
  reason!: string;
}

export const ASSIGNMENT_SORT_COLUMNS = ['effectiveFrom', 'effectiveTo', 'createdAt'] as const;

export class MeterAssignmentQueryDto extends BasePaginationDto {
  @ApiPropertyOptional({ description: 'Only the history of this sub meter.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  subMeterId?: number;

  @ApiPropertyOptional({ description: 'Only the history of this unit (every meter that ever measured it).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  unitId?: number;

  @ApiPropertyOptional({ description: 'Only assignments of this property.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  propertyId?: number;

  @ApiPropertyOptional({ description: 'true = only open assignments (the meter currently measures the unit); false = only ended ones.' })
  @IsOptional()
  @Transform(queryBoolean)
  @IsBoolean()
  active?: boolean;

  @ApiPropertyOptional({ enum: Object.values(ASSIGNMENT_END_REASON), description: 'Only assignments that ended for this reason (taken off the unit, replaced, moved).' })
  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsIn(Object.values(ASSIGNMENT_END_REASON))
  endReason?: AssignmentEndReason;

  @ApiPropertyOptional({ description: 'true = only assignments whose commissioning (date + baseline reading) is recorded; false = only those not commissioned yet.' })
  @IsOptional()
  @Transform(queryBoolean)
  @IsBoolean()
  commissioned?: boolean;

  @SortableBy(ASSIGNMENT_SORT_COLUMNS)
  override sortBy?: string;
}

/** The meter that took a unit over when another one was replaced (the next assignment of the unit, starting the day the old one ended). */
export class ReplacementSuccessorDto {
  @ApiProperty() assignmentId!: number;
  @ApiProperty() subMeterId!: number;
  @ApiPropertyOptional({ nullable: true }) subMeterCode!: string | null;
  @ApiPropertyOptional({ nullable: true }) subMeterSerialNumber!: string | null;
  @ApiPropertyOptional({ nullable: true }) commissionedOn!: string | null;
  @ApiPropertyOptional({ nullable: true, description: 'The replacement meter\'s opening reading.' }) initialReading!: number | null;
}

export class MeterAssignmentResponseDto {
  @ApiProperty() id!: number;
  @ApiProperty() subMeterId!: number;
  @ApiPropertyOptional({ nullable: true }) subMeterCode!: string | null;
  @ApiPropertyOptional({ nullable: true }) subMeterSerialNumber!: string | null;
  @ApiProperty() unitId!: number;
  @ApiPropertyOptional({ nullable: true }) unitNumber!: string | null;
  @ApiPropertyOptional({ nullable: true }) propertyId!: number | null;
  @ApiPropertyOptional({ nullable: true }) propertyName!: string | null;
  @ApiProperty({ example: '2026-11-01', description: 'First day the meter measured the unit.' }) effectiveFrom!: string;
  @ApiPropertyOptional({ nullable: true, example: '2026-11-10', description: 'The day it stopped measuring the unit (that day belongs to what came next); null while open.' }) effectiveTo!: string | null;
  @ApiProperty({ description: 'True while the meter still measures the unit.' }) isActive!: boolean;
  @ApiPropertyOptional({ nullable: true, enum: ['unmapped', 'replaced', 'remapped'] }) endReason!: AssignmentEndReason | null;
  @ApiProperty({ description: 'True once commissioning (date + baseline reading) has been recorded.' }) commissioned!: boolean;
  @ApiPropertyOptional({ nullable: true }) commissionedOn!: string | null;
  @ApiPropertyOptional({ nullable: true }) initialReading!: number | null;
  @ApiPropertyOptional({ nullable: true }) finalReading!: number | null;
  @ApiPropertyOptional({ nullable: true, description: 'Why the meter was mapped.' }) notes!: string | null;
  @ApiPropertyOptional({ nullable: true, description: 'Why the assignment ended (taken off, replaced, moved).' }) endNotes!: string | null;
  @ApiPropertyOptional({ nullable: true }) assignedByName!: string | null;
  @ApiPropertyOptional({ nullable: true }) endedByName!: string | null;
  @ApiProperty() createdAt!: Date;
  @ApiPropertyOptional({ nullable: true, type: ReplacementSuccessorDto, description: 'Only in the assignment list: for an assignment that ended because the meter was replaced, the meter that took the unit over.' })
  replacedBy?: ReplacementSuccessorDto | null;
}

export class ReplaceMeterResponseDto {
  @ApiProperty({ type: MeterAssignmentResponseDto, description: 'The outgoing meter\'s assignment, now closed.' }) ended!: MeterAssignmentResponseDto;
  @ApiProperty({ type: MeterAssignmentResponseDto, description: 'The replacement meter\'s new, open assignment on the same unit.' }) started!: MeterAssignmentResponseDto;
  @ApiPropertyOptional({ description: 'What happened to the reading sources\' identifiers: the old meter\'s closed, the new meter\'s mapped, and the sources that still wait for the new device\'s identifier.' })
  aliasSync?: AliasSyncResult;
}
