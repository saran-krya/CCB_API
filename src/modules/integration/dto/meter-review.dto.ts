import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsOptional, IsString, MaxLength } from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';
import { aliasColumns } from '../../../common/utils/sort.util';
import type { DuplicateCandidate } from '../../meter/meter-duplicate.service';
import { MeterKind } from '../../meter/meter-origin.constants';
import { MeterSyncReviewStatus } from '../entities/meter-sync-review.entity';

export const METER_REVIEW_SORT_COLUMNS = aliasColumns('r', ['createdAt', 'updatedAt', 'status', 'entityType', 'externalId']);

/** The three decisions an administrator can take on an external meter that looks like one CCB already holds. */
export const METER_REVIEW_RESOLUTION = {
  /** Map the external record to one of the listed CCB meters of the same kind. No field of that meter is written by the decision. */
  LINK: 'link',
  /** Create the external record as a separate EXTERNAL-origin meter (refused while a unique identifier still collides with a listed meter). */
  CREATE: 'create',
  /** Keep it out of the inventory. It stays on file and later syncs skip it. */
  REJECT: 'reject',
} as const;
export type MeterReviewResolution = (typeof METER_REVIEW_RESOLUTION)[keyof typeof METER_REVIEW_RESOLUTION];

export class ListMeterReviewsQueryDto extends BasePaginationDto {
  @SortableBy(METER_REVIEW_SORT_COLUMNS)
  override sortBy?: string;

  @ApiPropertyOptional({ enum: MeterSyncReviewStatus })
  @IsOptional()
  @Transform(({ value }) => (value === '' ? undefined : value))
  @IsEnum(MeterSyncReviewStatus)
  status?: MeterSyncReviewStatus;
}

export class ResolveMeterReviewDto {
  @ApiProperty({ enum: Object.values(METER_REVIEW_RESOLUTION) })
  @IsIn(Object.values(METER_REVIEW_RESOLUTION))
  resolution!: MeterReviewResolution;

  @ApiPropertyOptional({ description: 'Required for `link`: the id of one of the candidate meters listed on the review.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  candidateId?: number;

  @ApiPropertyOptional({ description: 'Why the administrator decided this way (kept on the review and in the audit entry).', maxLength: 500 })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(500)
  note?: string;
}

/** One field a source owns, as CCB holds it and as the source sends it: what a link would leave as it is until the source next changes the record, and then overwrite. */
export class MeterFieldDiffDto {
  @ApiProperty() field!: string;
  @ApiProperty() label!: string;
  @ApiProperty({ description: 'What the CCB meter holds now.' }) ccbValue!: unknown;
  @ApiProperty({ description: 'What the source sent, in the form it would be stored.' }) sourceValue!: unknown;
  @ApiProperty({ description: 'True when the two differ.' }) differs!: boolean;
}

/** A CCB meter the record may duplicate, with — for a meter of the same kind that can be linked — how the fields the source owns compare. */
export type MeterReviewCandidateDto = DuplicateCandidate & { fieldDiffs?: MeterFieldDiffDto[] };

export class MeterReviewResponseDto {
  @ApiProperty() id!: number;
  @ApiProperty() sourceId!: number;
  @ApiProperty() sourceName!: string;
  @ApiProperty({ enum: ['master_meters', 'sub_meters'] }) entityType!: string;
  @ApiProperty({ enum: MeterKind }) kind!: MeterKind;
  @ApiProperty() externalId!: string;
  @ApiPropertyOptional() externalUpdatedAt!: string | null;
  @ApiProperty({ enum: MeterSyncReviewStatus }) status!: MeterSyncReviewStatus;
  @ApiProperty({ description: 'What the source sent for the fields it owns, after its field mapping.' }) payload!: Record<string, unknown>;
  @ApiProperty({ description: 'What the source reported about where the meter is: reference information only. It never assigns, installs or commissions a meter — that is Meter Lifecycle.' }) context!: Record<string, unknown> | null;
  @ApiProperty({ description: 'The CCB meters this record may duplicate, with the evidence for each (and, on one review, the fields a link would let the source overwrite).' }) candidates!: MeterReviewCandidateDto[];
  @ApiPropertyOptional({ description: 'The fields this source owns on this kind of meter: what a later sync may overwrite once the meter is linked to it. Only on one review (the decision screen).' }) ownedFields?: string[];
  @ApiPropertyOptional({ description: 'Why the values the source sent could not be applied as sent (a value of the wrong type, too long, not on its list). Only on one review.' }) sourceProblems?: string[];
  @ApiPropertyOptional() parentEntityId!: number | null;
  @ApiPropertyOptional() resolvedEntityId!: number | null;
  @ApiPropertyOptional() resolvedAt!: string | null;
  @ApiPropertyOptional() resolutionNote!: string | null;
  @ApiProperty() createdAt!: string;
  @ApiProperty() updatedAt!: string;
}

/** The most reviews one bulk decision may carry. */
export const BULK_REVIEW_MAX = 200;

/** POST /integration-sources/:id/meter-reviews/bulk-resolve — one decision for many held meters. Without `confirm: true` it only PREVIEWS: what would be applied and what would be left for a person, and why. */
export class BulkResolveMeterReviewsDto {
  @ApiProperty({ type: [Number], description: 'The reviews to decide (of this source, still pending).' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(BULK_REVIEW_MAX)
  @Type(() => Number)
  @IsInt({ each: true })
  reviewIds!: number[];

  @ApiProperty({ enum: Object.values(METER_REVIEW_RESOLUTION) })
  @IsIn(Object.values(METER_REVIEW_RESOLUTION))
  resolution!: MeterReviewResolution;

  @ApiPropertyOptional({ description: 'Why (kept on each review and in its audit entry).', maxLength: 500 })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(500)
  note?: string;

  @ApiPropertyOptional({ description: 'false / absent: preview only, nothing is written. true: apply the decision to every review the preview would apply.' })
  @IsOptional()
  @Transform(({ obj, key }) => obj[key])
  @IsBoolean()
  confirm?: boolean;
}

export type BulkReviewOutcome = 'would_apply' | 'applied' | 'skipped' | 'failed';

export interface BulkReviewItem {
  reviewId: number;
  externalId: string | null;
  outcome: BulkReviewOutcome;
  /** For a link: the CCB meter it goes to. */
  candidateId?: number;
  /** Why a review is left for a person, or why it failed. */
  reason?: string;
}

export interface BulkReviewResult {
  /** true: the decision was applied; false: this is a preview. */
  confirmed: boolean;
  resolution: MeterReviewResolution;
  items: BulkReviewItem[];
  counts: { applicable: number; applied: number; skipped: number; failed: number };
}
