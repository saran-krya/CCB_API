import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';
import { MAX_ASSIGNMENT_READING } from '../meter-assignment.constants';
import { MeterEventStatus, MeterEventType } from '../entities/meter-event.entity';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const READING_OPTIONS = { allowNaN: false, allowInfinity: false, maxDecimalPlaces: 4 } as const;

/** The shortest explanation of why a register restarted: this decides what the bill does with the stretch around it, so "ok" is not enough. */
export const METER_EVENT_REASON_MIN_LENGTH = 10;
export const METER_EVENT_NOTE_MAX_LENGTH = 500;

export class ProposeMeterEventDto {
  @ApiPropertyOptional({ description: 'The sub meter whose register restarted. Optional when `sourceReadingId` is given (the reading\'s meter is used).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  subMeterId?: number;

  @ApiProperty({ enum: Object.values(MeterEventType), description: 'reset: the register was set back; rollover: it passed its largest value and started again; baseline_correction: its value was corrected without any real consumption.' })
  @IsIn(Object.values(MeterEventType))
  eventType!: MeterEventType;

  @ApiPropertyOptional({ example: '2026-11-18', description: 'The first day the NEW register state applies (readings before it belong to the old state). Cannot be in the future. Defaults to the date of `sourceReadingId`.' })
  @IsOptional()
  @Matches(ISO_DATE, { message: 'eventDate must be a date written YYYY-MM-DD' })
  eventDate?: string;

  @ApiPropertyOptional({
    description:
      'The last register value of the OLD state (for a roll-over, the value the register wraps at). Required unless `sourceReadingId` is given — then the last accepted reading before the event is proposed.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber(READING_OPTIONS)
  @Min(0)
  @Max(MAX_ASSIGNMENT_READING)
  readingBefore?: number;

  @ApiPropertyOptional({ description: 'The first register value of the NEW state (default 0). Required for a baseline correction.' })
  @IsOptional()
  @Type(() => Number)
  @IsNumber(READING_OPTIONS)
  @Min(0)
  @Max(MAX_ASSIGNMENT_READING)
  baselineAfter?: number;

  @ApiPropertyOptional({ description: 'The reading flagged "counter went backwards" (VAL-008) this event is proposed from.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sourceReadingId?: number;

  @ApiProperty({ description: 'Why the register restarted (a device replaced under the same code, a firmware reset, a counter that wrapped …). Kept in the audit trail.' })
  @IsString()
  @IsNotEmpty()
  @MinLength(METER_EVENT_REASON_MIN_LENGTH)
  @MaxLength(METER_EVENT_NOTE_MAX_LENGTH)
  reason!: string;
}

export class VerifyMeterEventDto {
  @ApiPropertyOptional({ description: 'What was checked (a technician\'s report, the device display …).' })
  @IsOptional()
  @IsString()
  @MaxLength(METER_EVENT_NOTE_MAX_LENGTH)
  note?: string;
}

export class RejectMeterEventDto {
  @ApiProperty({ description: 'Why the proposed event is not accepted.' })
  @IsString()
  @IsNotEmpty()
  @MinLength(5)
  @MaxLength(METER_EVENT_NOTE_MAX_LENGTH)
  reason!: string;
}

export const METER_EVENT_SORT_COLUMNS = ['eventDate', 'createdAt', 'status'] as const;

export class MeterEventQueryDto extends BasePaginationDto {
  @ApiPropertyOptional({ description: 'Only the events of this sub meter.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  subMeterId?: number;

  @ApiPropertyOptional({ enum: Object.values(MeterEventStatus) })
  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsIn(Object.values(MeterEventStatus))
  status?: MeterEventStatus;

  @ApiPropertyOptional({ enum: Object.values(MeterEventType) })
  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsIn(Object.values(MeterEventType))
  eventType?: MeterEventType;

  @SortableBy(METER_EVENT_SORT_COLUMNS)
  override sortBy?: string;
}

export interface MeterEventResponse {
  id: number;
  subMeterId: number;
  subMeterCode: string | null;
  serialNumber: string | null;
  unitNumber: string | null;
  eventType: MeterEventType;
  eventDate: string;
  readingBefore: number | null;
  baselineAfter: number;
  status: MeterEventStatus;
  reason: string;
  sourceReadingId: number | null;
  recordedById: number | null;
  recordedByName: string | null;
  recordedAt: Date;
  verifiedById: number | null;
  verifiedByName: string | null;
  verifiedAt: Date | null;
  verificationNote: string | null;
  /** Readings that were re-evaluated when the event was verified (only on the verify response). */
  reevaluatedReadings?: number;
}
