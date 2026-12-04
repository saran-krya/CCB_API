import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsEnum, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncExecutionStatus, SyncTriggerType, SyncType } from '../entities/sync-execution.entity';
import { ConflictResolution, SyncRecordAction } from '../entities/sync-record-result.entity';

/** POST /integration-sources/:id/sync — "Sync Now" (full or incremental), "Full Sync", "Incremental Sync"
 *  and "Sync Selected Entities" from the spec are all this one endpoint: `syncType` picks full vs
 *  incremental, an omitted `entityTypes` means "every entity type this source supports" (Sync Now / Full /
 *  Incremental Sync), an explicit list means "Sync Selected Entities". */
export class TriggerSyncDto {
  @ApiProperty({ enum: SyncType })
  @IsEnum(SyncType)
  syncType!: SyncType;

  @ApiPropertyOptional({ enum: MappedEntityType, isArray: true })
  @IsArray()
  @IsEnum(MappedEntityType, { each: true })
  @IsOptional()
  entityTypes?: MappedEntityType[];
}

/** POST /integration-sources/:id/records/retry — retry ONE external record (a failed one, or one held for review). */
export class RetryRecordDto {
  @ApiProperty({ enum: MappedEntityType })
  @IsEnum(MappedEntityType)
  entityType!: MappedEntityType;

  @ApiProperty({ description: 'The provider\'s own id of the record.' })
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  externalId!: string;
}

export class ResolveConflictDto {
  @ApiProperty({ enum: [ConflictResolution.KEPT_CCB, ConflictResolution.APPLIED_EXTERNAL] })
  @IsIn([ConflictResolution.KEPT_CCB, ConflictResolution.APPLIED_EXTERNAL])
  resolution!: ConflictResolution.KEPT_CCB | ConflictResolution.APPLIED_EXTERNAL;
}

export class SyncExecutionResponseDto {
  @ApiProperty() id!: number;
  @ApiProperty() sourceId!: number;
  @ApiProperty({ enum: SyncTriggerType }) triggerType!: SyncTriggerType;
  @ApiProperty({ enum: SyncType }) syncType!: SyncType;
  @ApiProperty({ type: [String] }) entityTypes!: string[];
  @ApiProperty({ enum: SyncExecutionStatus }) status!: SyncExecutionStatus;
  @ApiProperty() startedAt!: string;
  @ApiPropertyOptional() finishedAt!: string | null;
  @ApiProperty() recordsFetched!: number;
  @ApiProperty() recordsCreated!: number;
  @ApiProperty() recordsUpdated!: number;
  @ApiProperty() recordsSkipped!: number;
  @ApiProperty() recordsFailed!: number;
  @ApiPropertyOptional() errorSummary!: string | null;
  @ApiPropertyOptional() triggeredBy!: number | null;
  @ApiPropertyOptional({ description: 'Milliseconds, once finished.' }) durationMs!: number | null;
  @ApiPropertyOptional({ description: 'Master-data outcomes beyond created / updated / skipped: records linked to an existing CCB record, archived or reactivated because of the source, and held for a person.' })
  lifecycle!: { adopted: number; archived: number; reactivated: number; review: number; conflict: number } | null;
  @ApiPropertyOptional({ description: 'Safety notices of the lifecycle step (nothing archived because the source returned nothing, or too much vanished at once).' })
  warnings!: string[] | null;
}

/** One record of a source's retry queue: an external record that is NOT in CCB because processing it failed. */
export class FailedRecordResponseDto {
  @ApiProperty() id!: number;
  @ApiProperty() sourceId!: number;
  @ApiProperty({ enum: MappedEntityType }) entityType!: MappedEntityType;
  @ApiProperty() externalId!: string;
  @ApiPropertyOptional() externalUpdatedAt!: string | null;
  @ApiProperty() errorMessage!: string;
  @ApiProperty({ description: 'A retry can succeed (an unresolved parent, a transient error) — otherwise the record\'s data or the mapping must change first.' }) retryable!: boolean;
  @ApiProperty() attempts!: number;
  @ApiProperty() firstFailedAt!: string;
  @ApiProperty() lastFailedAt!: string;
  @ApiPropertyOptional() lastExecutionId!: number | null;
}

/** A master-data record of a source that needs a person (flagged on its mapping). */
export class ReviewRecordResponseDto {
  @ApiProperty() mappingId!: number;
  @ApiProperty({ enum: MappedEntityType }) entityType!: MappedEntityType;
  @ApiProperty({ description: 'The CCB record.' }) entityId!: number;
  @ApiProperty() externalId!: string;
  @ApiProperty({ description: 'Where the record stands AT THE SOURCE: present | missing | inactive | deleted.' }) sourceStatus!: string;
  @ApiPropertyOptional() missingSince!: string | null;
  @ApiPropertyOptional({ description: 'Why a person has to look at it.' }) reviewReason!: string | null;
  @ApiPropertyOptional() lastSeenAt!: string | null;
  @ApiPropertyOptional() lastSyncedAt!: string | null;
}

/** One source's link to a CCB record: which source supplied it and under which id of the source's own. The "Source" card of a Community / Property / Unit page. */
export class RecordLinkResponseDto {
  @ApiProperty() mappingId!: number;
  @ApiProperty() sourceId!: number;
  @ApiProperty() sourceName!: string;
  @ApiProperty() sourceCode!: string;
  @ApiProperty({ description: 'The record’s id AT THE SOURCE.' }) externalId!: string;
  @ApiProperty({ description: 'Where the record stands AT THE SOURCE: present | missing | inactive | deleted.' }) sourceStatus!: string;
  @ApiPropertyOptional({ description: 'Why a person has to look at it, when one does.' }) reviewReason!: string | null;
  @ApiPropertyOptional() lastSeenAt!: string | null;
  @ApiPropertyOptional() lastSyncedAt!: string | null;
}

/** Per entity type (communities, properties, units, master meters, sub meters): what a source has linked — counted from its source mappings — and what is wrong with some of it. */
export class EntityStatusResponseDto {
  @ApiProperty({ enum: MappedEntityType }) entityType!: MappedEntityType;
  @ApiProperty({ description: 'Records of this type linked to the source.' }) linked!: number;
  @ApiProperty({ description: 'Linked records the source no longer offers (missing) or reports inactive / deleted.' }) goneAtSource!: number;
  @ApiProperty({ description: 'Linked records flagged for a person.' }) needsReview!: number;
  @ApiProperty({ description: 'External records of this type waiting in the retry queue.' }) failed!: number;
  @ApiPropertyOptional({ description: 'The last time a listing offered any record of this type.' }) lastSeenAt!: string | null;
  @ApiPropertyOptional({ description: 'The last time a record of this type was written.' }) lastSyncedAt!: string | null;
}

export class SyncRecordResultResponseDto {
  @ApiProperty() id!: number;
  @ApiProperty() executionId!: number;
  @ApiProperty({ enum: MappedEntityType }) entityType!: MappedEntityType;
  @ApiProperty() externalId!: string;
  @ApiPropertyOptional() ccbEntityId!: number | null;
  @ApiProperty({ enum: SyncRecordAction }) action!: SyncRecordAction;
  @ApiPropertyOptional() errorMessage!: string | null;
  @ApiProperty() retryable!: boolean;
  @ApiPropertyOptional() conflictDetails!: { field: string; ccbValue: unknown; externalValue: unknown; conflictingSourceId: number }[] | null;
  @ApiPropertyOptional({ enum: ConflictResolution }) conflictResolution!: ConflictResolution | null;
  @ApiPropertyOptional({ description: 'The meter review item this record was held as (action = review).' }) reviewId!: number | null;
  @ApiPropertyOptional({ description: 'That review item\'s current status: pending | linked | created | rejected.' }) reviewStatus!: string | null;
  @ApiProperty() createdAt!: string;
}
