import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsArray, IsEnum, IsIn, IsOptional } from 'class-validator';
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
  @ApiProperty() createdAt!: string;
}
