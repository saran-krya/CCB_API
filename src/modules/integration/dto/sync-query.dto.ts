import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional } from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';
import { aliasColumns } from '../../../common/utils/sort.util';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncRecordAction } from '../entities/sync-record-result.entity';

/** The fields a source's sync-execution history can be sorted by (`sortBy`) → the column each sorts on. The list's query contract: anything else is a 400. */
export const SYNC_EXECUTION_SORT_COLUMNS = aliasColumns('e', ['startedAt', 'finishedAt', 'status', 'triggerType', 'syncType', 'recordsFetched', 'recordsCreated', 'recordsUpdated', 'recordsSkipped', 'recordsFailed']);
/** The fields one sync execution's record results can be sorted by (`sortBy`) → the column each sorts on. The list's query contract: anything else is a 400. */
export const SYNC_RECORD_RESULT_SORT_COLUMNS = aliasColumns('r', ['createdAt', 'action', 'entityType', 'externalId']);

export class ListSyncExecutionsQueryDto extends BasePaginationDto {
  @SortableBy(SYNC_EXECUTION_SORT_COLUMNS)
  override sortBy?: string;
}

export class ListSyncRecordResultsQueryDto extends BasePaginationDto {
  @SortableBy(SYNC_RECORD_RESULT_SORT_COLUMNS)
  override sortBy?: string;

  @ApiPropertyOptional({ enum: SyncRecordAction })
  @IsOptional()
  action?: SyncRecordAction;
}

/** The fields a source's retry queue can be sorted by. */
export const SYNC_FAILED_RECORD_SORT_COLUMNS = aliasColumns('f', ['lastFailedAt', 'firstFailedAt', 'attempts', 'entityType', 'externalId']);
/** The fields a source's review list can be sorted by. */
export const SYNC_REVIEW_RECORD_SORT_COLUMNS = aliasColumns('m', ['missingSince', 'lastSeenAt', 'lastSyncedAt', 'entityType', 'externalId']);

export class ListFailedRecordsQueryDto extends BasePaginationDto {
  @SortableBy(SYNC_FAILED_RECORD_SORT_COLUMNS)
  override sortBy?: string;

  @ApiPropertyOptional({ enum: MappedEntityType })
  @IsOptional()
  @IsIn(Object.values(MappedEntityType))
  entityType?: MappedEntityType;

  @ApiPropertyOptional({ description: 'true: only those a retry can help; false: only those whose data or mapping must change first.' })
  @IsOptional()
  @Transform(({ value }) => (value === 'true' || value === true ? true : value === 'false' || value === false ? false : undefined))
  @IsBoolean()
  retryable?: boolean;
}

export class ListReviewRecordsQueryDto extends BasePaginationDto {
  @SortableBy(SYNC_REVIEW_RECORD_SORT_COLUMNS)
  override sortBy?: string;

  @ApiPropertyOptional({ enum: MappedEntityType })
  @IsOptional()
  @IsIn(Object.values(MappedEntityType))
  entityType?: MappedEntityType;
}
