import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsBoolean, IsDateString, IsEmpty, IsEnum, IsIn, IsInt, IsNotEmpty, IsNumber, IsObject, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';
import { queryBoolean } from '../../../common/utils/query-boolean.transform';
import { MeterStatus } from '../entities/meter-status.enum';
import { CommunityStatus } from '../../community/entities/community.entity';
import { PropertyStatus } from '../../property/entities/property.entity';
import { UnitStatus } from '../../unit/entities/unit.entity';
import { SUB_METER_MAPPING_FILTERS, SubMeterMappingFilter } from '../meter-inventory.rules';
import { DEACTIVATION_REASON_MAX_LENGTH } from '../master-meter-lifecycle.rules';
import { MeterKind } from '../meter-origin.constants';

/**
 * The master-data fields a meter carries beyond its identity. Meter type, size, communication type and unit of measure are values of managed lists (Settings > Lists): the service checks
 * each against the ACTIVE list before it is stored, and stores the list value's code. `null` clears a field; leaving it out leaves it as it is.
 */
export class MeterMasterDataFieldsDto {
  @ApiPropertyOptional({ description: 'Code (or label) of an active value of the Meter type list.' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  meterType?: string | null;

  @ApiPropertyOptional({ description: 'Code (or label) of an active value of the Meter size list.' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  meterSize?: string | null;

  @ApiPropertyOptional({ description: 'Code (or label) of an active value of the Communication type list.' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  communicationType?: string | null;

  @ApiPropertyOptional({ description: 'Code (or label) of an active value of the Unit of measure list.' })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  unitOfMeasure?: string | null;

  @ApiPropertyOptional({ description: 'Free-form technical details: an object of named values (up to 8 KB).' })
  @IsOptional()
  @IsObject()
  technicalDetails?: Record<string, unknown> | null;
}

export class CreateMasterMeterDto extends MeterMasterDataFieldsDto {
  // required: a meter is identified (and matched to a provider's meter) by its serial number; the unique index stays the last word on duplicates
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: 'Serial Number is required' })
  @MaxLength(100)
  serialNumber!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  dtuId?: string;

  @Type(() => Number)
  @IsInt()
  propertyId!: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  mBusAddress?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  meterMake?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  meterModel?: string;

  @IsOptional()
  @IsDateString()
  installationDate?: string;
}

export class UpdateMasterMeterDto extends MeterMasterDataFieldsDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  serialNumber?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  dtuId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  mBusAddress?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  meterMake?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  meterModel?: string;

  @IsOptional()
  @IsDateString()
  installationDate?: string;
}

export class SetMeterStatusDto {
  @IsEnum(MeterStatus)
  status!: MeterStatus;
}

/** A master meter's status change: the same body as a sub meter's, plus the reason a deactivation must carry (checked by the service, which also decides eligibility). */
export class SetMasterMeterStatusDto extends SetMeterStatusDto {
  @ApiPropertyOptional({ description: 'Why the meter is being deactivated. Required when status is inactive; kept in the audit entry.', maxLength: DEACTIVATION_REASON_MAX_LENGTH })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(DEACTIVATION_REASON_MAX_LENGTH)
  reason?: string;
}

/** A sub meter's status change: the same body as a master meter's — the reason a deactivation must carry (checked by the service, which also decides eligibility: a meter on a unit is refused). */
export class SetSubMeterStatusDto extends SetMeterStatusDto {
  @ApiPropertyOptional({ description: 'Why the meter is being deactivated. Required when status is inactive; kept in the audit entry.', maxLength: DEACTIVATION_REASON_MAX_LENGTH })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(DEACTIVATION_REASON_MAX_LENGTH)
  reason?: string;
}

export class CreateSubMeterDto extends MeterMasterDataFieldsDto {
  // required: a meter is identified (and matched to a provider's meter) by its serial number; the unique index stays the last word on duplicates
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: 'Serial Number is required' })
  @MaxLength(100)
  serialNumber!: string;

  @Type(() => Number)
  @IsInt()
  masterMeterId!: number;

  @Type(() => Number)
  @IsInt()
  propertyId!: number;

  // Registering a sub meter NEVER puts it on a unit: it is created in stock, and put on a unit only through the Meter Assignment workflow (POST sub-meters/:id/assign).
  // The property exists only so a request that still sends a unit is refused with this message instead of the pipe's generic "should not exist".
  @IsEmpty({ message: 'A sub meter cannot be registered on a unit — register it in stock, then put it on a unit with the Meter Assignment workflow' })
  unitId?: undefined;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  mBusAddress?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  floor?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  meterMake?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  meterModel?: string;

  @IsOptional()
  @IsDateString()
  installationDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  customerAccountNumber?: string;
}

export class UpdateSubMeterDto extends MeterMasterDataFieldsDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  serialNumber?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  unitId?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  mBusAddress?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  floor?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  meterMake?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  meterModel?: string;

  @IsOptional()
  @IsDateString()
  installationDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  customerAccountNumber?: string;
}

/**
 * The sort allowlists of the two meter lists (`sortBy` → the column each sorts on). The lists' query contract: anything else is a 400. `id` is the lists' own
 * fallback (newest registration last / first), `propertyName` / `communityName` / `unitNumber` / `masterMeterCode` sort on the joined row.
 */
export const MASTER_METER_SORT_COLUMNS = {
  id: 'm.id',
  masterMeterCode: 'm.masterMeterCode',
  serialNumber: 'm.serialNumber',
  dtuId: 'm.dtuId',
  propertyName: 'property.name',
  communityName: 'community.name',
  status: 'm.status',
  installationDate: 'm.installationDate',
  createdAt: 'm.createdAt',
} as const;
export const SUB_METER_SORT_COLUMNS = {
  id: 's.id',
  subMeterCode: 's.subMeterCode',
  serialNumber: 's.serialNumber',
  masterMeterCode: 'masterMeter.masterMeterCode',
  propertyName: 'property.name',
  communityName: 'community.name',
  unitNumber: 'unit.unitNumber',
  status: 's.status',
  installationDate: 's.installationDate',
  createdAt: 's.createdAt',
} as const;
/** What the meter lists' `search` looks in — every word must match one of these (a meter is found by what an operator has in hand: its code, serial number, unit or master meter). */
export const MASTER_METER_SEARCH_COLUMNS = ['m.master_meter_code', 'm.serial_number', 'm.dtu_id'] as const;
export const SUB_METER_SEARCH_COLUMNS = ['s.sub_meter_code', 's.serial_number', 'unit.unit_number', 'masterMeter.master_meter_code'] as const;

/** The filters both meter lists share. Not sortable by itself: each list narrows `sortBy` to its own fields (validation inherited from a parent class would AND the two lists' allowlists together). */
export class MeterFilterQueryDto extends BasePaginationDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  propertyId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  communityId?: number;

  @ApiPropertyOptional({ enum: MeterStatus })
  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsEnum(MeterStatus)
  status?: MeterStatus;

  @ApiPropertyOptional({ description: 'Meter type list code.' })
  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsString()
  @MaxLength(50)
  meterType?: string;

  @ApiPropertyOptional({ description: 'Manufacturer: part of the make, any case.' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? undefined : value))
  @IsString()
  @MaxLength(100)
  manufacturer?: string;

  @ApiPropertyOptional({ description: 'Integration source: meters it created, or meters linked to it.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sourceId?: number;
}

/** The master meter list (and its export). */
export class MeterQueryDto extends MeterFilterQueryDto {
  @SortableBy(MASTER_METER_SORT_COLUMNS)
  override sortBy?: string;
}


const emptyStringToUndefined = ({ value }: { value: unknown }) => (value === '' ? undefined : value);

/** The sort allowlists of the Meter Management drill-down lists (`sortBy` → column). The lists' query contract: anything else is a 400. */
export const METER_COMMUNITY_OVERVIEW_SORT_COLUMNS = { name: 'c.name', communityCode: 'c.communityCode', status: 'c.status' } as const;
export const METER_PROPERTY_OVERVIEW_SORT_COLUMNS = { name: 'p.name', propertyCode: 'p.propertyCode', status: 'p.status' } as const;
// the unit list orders by the raw columns (its query has no joins, so there is nothing for TypeORM to alias)
export const METER_UNIT_OVERVIEW_SORT_COLUMNS = { unitNumber: 'u.unit_number', floorNumber: 'u.floor_number', status: 'u.status' } as const;

export class MeterCommunitiesOverviewQueryDto extends BasePaginationDto {
  @SortableBy(METER_COMMUNITY_OVERVIEW_SORT_COLUMNS)
  override sortBy?: string;

  @ApiPropertyOptional({ enum: CommunityStatus })
  @IsOptional()
  @Transform(emptyStringToUndefined)
  @IsEnum(CommunityStatus)
  status?: CommunityStatus;
}

export class MeterPropertiesOverviewQueryDto extends BasePaginationDto {
  @SortableBy(METER_PROPERTY_OVERVIEW_SORT_COLUMNS)
  override sortBy?: string;

  @ApiPropertyOptional({ enum: PropertyStatus })
  @IsOptional()
  @Transform(emptyStringToUndefined)
  @IsEnum(PropertyStatus)
  status?: PropertyStatus;
}

export class MeterUnitsOverviewQueryDto extends BasePaginationDto {
  @SortableBy(METER_UNIT_OVERVIEW_SORT_COLUMNS)
  override sortBy?: string;

  @ApiPropertyOptional({ enum: UnitStatus })
  @IsOptional()
  @Transform(emptyStringToUndefined)
  @IsEnum(UnitStatus)
  status?: UnitStatus;

  @ApiPropertyOptional({ description: 'true = only units that have a sub meter; false = only units without one (the units a meter can still be mapped to).' })
  @IsOptional()
  @Transform(queryBoolean)
  @IsBoolean()
  hasSubMeter?: boolean;
}

/** The sub meter list: the shared meter filters plus where the meter stands on its unit (Meter Inventory, Meter Operations > Installation). */
export class SubMeterQueryDto extends MeterFilterQueryDto {
  @SortableBy(SUB_METER_SORT_COLUMNS)
  override sortBy?: string;

  @ApiPropertyOptional({ enum: SUB_METER_MAPPING_FILTERS, description: 'mapped = on a unit; unmapped = in stock; commissioned / not_commissioned = on a unit with / without its baseline reading recorded.' })
  @IsOptional()
  @Transform(emptyStringToUndefined)
  @IsIn(SUB_METER_MAPPING_FILTERS)
  mapping?: SubMeterMappingFilter;
}


/** GET meters/duplicate-check: which existing meters look like the one being registered. Read-only; the register form shows the answer as a warning. */
export class DuplicateCheckQueryDto {
  @ApiProperty({ enum: MeterKind })
  @IsEnum(MeterKind)
  kind!: MeterKind;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  serialNumber?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  dtuId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  mBusAddress?: string;

  @ApiPropertyOptional({ description: 'Master meters: the property the meter would belong to.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  propertyId?: number;

  @ApiPropertyOptional({ description: 'Sub meters: the master meter the meter would belong to.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  masterMeterId?: number;

  @ApiPropertyOptional({ description: 'The meter being edited, so it never matches itself.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  excludeId?: number;
}

/** Upper bound for an id list sent in one request (a whole estate-day of readings is about 2,000). */
export const MAX_BATCH_IDS = 5000;

export class DailyMeterReadingSummaryQueryDto {
  @ApiPropertyOptional({ description: 'Reading date (YYYY-MM-DD) — defaults to today' })
  @IsOptional()
  @IsDateString()
  date?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  communityId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  propertyId?: number;
}

// Shared by the three "by-community" daily-reading aggregate endpoints (anomalies-by-community,
// reading-status-by-community, property-summary) — previously each took `date`/`communityId` as bare
// `@Query()` strings with no validation at all, so a malformed date or a non-numeric communityId
// silently reached the query builder (an invalid date yields zero/all rows instead of a clear 400; a
// non-numeric communityId becomes `NaN` and matches nothing). A valid request behaves identically to
// before — this only adds a 400 for input that was already wrong, never new default/behavior for
// correct input. anomalies-by-community takes `date` only; the other two also accept `communityId`.
export class DailyReadingsByCommunityQueryDto {
  @ApiPropertyOptional({ description: 'Reading date (YYYY-MM-DD) — defaults to today' })
  @IsOptional()
  @IsDateString()
  date?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  communityId?: number;
}


// Received-vs-missing trend — startDate/endDate are REQUIRED (unlike the single-date endpoints
// above, a trend with no explicit range isn't a meaningful request). The 1-90-day span check lives
// in the controller (mirrors the identical, already-established convention on
// EstateSummaryController.getTrend — same TREND_MAX_DAYS-style limit, same reason: bound the
// response size and the day-by-day loop this powers).
export class DailyReadingsTrendQueryDto {
  @ApiProperty({ description: 'Range start (YYYY-MM-DD), inclusive' })
  @IsDateString()
  startDate!: string;

  @ApiProperty({ description: 'Range end (YYYY-MM-DD), inclusive' })
  @IsDateString()
  endDate!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  communityId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  propertyId?: number;
}

export type DailyReadingValidationStatus = 'clean' | 'anomaly' | 'missing';

/**
 * The daily readings list's sort fields. Five are real columns (`sortBy` → the column it sorts on; `closingReading` is the screen's name for the
 * reading value); the four COMPUTED ones are derived per row from the reading history, so they cannot be ordered by SQL and are sorted in memory
 * by property name. Anything else is a 400.
 */
export const DAILY_READING_SQL_SORT_COLUMNS = {
  readingDate: 'r.readingDate',
  meterId: 'r.meterId',
  readingValue: 'r.readingValue',
  unit: 'propertyUnit.unitNumber',
  closingReading: 'r.readingValue',
} as const;
export const DAILY_READING_COMPUTED_SORT_FIELDS = ['openingReading', 'consumption', 'thirtyDayAvg', 'deviationPercent'] as const;
export const DAILY_READING_SORT_FIELDS = [...Object.keys(DAILY_READING_SQL_SORT_COLUMNS), ...DAILY_READING_COMPUTED_SORT_FIELDS];
/** What the daily readings' `search` looks in (the meter id of the reading). */
export const DAILY_READING_SEARCH_COLUMNS = ['r.meter_id'] as const;

export class DailyMeterReadingQueryDto extends BasePaginationDto {
  @ApiPropertyOptional({ description: 'Reading date (YYYY-MM-DD) — defaults to today. Ignored when startDate/endDate are both provided.' })
  @IsOptional()
  @IsDateString()
  date?: string;

  @ApiPropertyOptional({ description: 'Range start (YYYY-MM-DD), inclusive — used together with endDate instead of a single date (e.g. a billing-cycle reading period).' })
  @IsOptional()
  @IsDateString()
  startDate?: string;

  @ApiPropertyOptional({ description: 'Range end (YYYY-MM-DD), inclusive — used together with startDate instead of a single date.' })
  @IsOptional()
  @IsDateString()
  endDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  communityId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  propertyId?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  unitId?: number;

  @ApiPropertyOptional({ description: 'Filter to readings created by one ingested SFTP file (SftpIngestionLog.id, via meter_readings.source_file_id)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sourceFileId?: number;

  @ApiPropertyOptional({ enum: ['clean', 'anomaly', 'missing'] })
  @IsOptional()
  @IsIn(['clean', 'anomaly', 'missing'])
  validationStatus?: DailyReadingValidationStatus;

  @ApiPropertyOptional({ enum: ['pending', 'approved', 'rejected'] })
  @IsOptional()
  @IsIn(['pending', 'approved', 'rejected'])
  approvalStatus?: 'pending' | 'approved' | 'rejected';

  @SortableBy(DAILY_READING_SORT_FIELDS)
  override sortBy?: string;
}

// Approve/revoke one or more Daily Meter Readings by their real MeterReading.id (the same `id`
// field already returned on every mapped row — see mapDailyReadingToItem). Bulk, not per-row, since
// the existing (previously fake, now real) UI already supports "Approve Selected"/"Approve All
// Clean" as one action across many rows — a single endpoint handles both the 1-row and N-row case.
export class SetReadingApprovalDto {
  @ApiProperty({ type: [Number], description: 'MeterReading ids to approve or revoke', maxItems: MAX_BATCH_IDS })
  @IsArray()
  @ArrayMaxSize(MAX_BATCH_IDS)
  @IsInt({ each: true })
  @Type(() => Number)
  readingIds!: number[];

  @ApiPropertyOptional({ description: 'A note kept on the reading with who and when (optional when approving or revoking)' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

// Reject one or more readings: a reviewer decides they are wrong. A reason is mandatory (it is kept on the reading with who and when).
export class RejectReadingsDto {
  @ApiProperty({ type: [Number], description: 'MeterReading ids to reject', maxItems: MAX_BATCH_IDS })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_BATCH_IDS)
  @IsInt({ each: true })
  @Type(() => Number)
  readingIds!: number[];

  @ApiProperty({ description: 'Why the reading is wrong' })
  @IsString()
  @IsNotEmpty()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}

// Correct ONE reading's value (a reading that arrived blank or wrong, or an estimate). The value as received is kept; the corrected reading goes back to
// pending, so a second pair of eyes (or the same reviewer, deliberately) approves it.
export class CorrectReadingDto {
  @ApiProperty({ description: 'The corrected meter reading' })
  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 4 })
  @Min(0)
  @Max(9999999999.9999)
  value!: number;

  @ApiProperty({ description: 'Why the value is being corrected' })
  @IsString()
  @IsNotEmpty()
  @MinLength(3)
  @MaxLength(500)
  reason!: string;
}
