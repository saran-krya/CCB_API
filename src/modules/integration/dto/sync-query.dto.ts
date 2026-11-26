import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional } from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';
import { aliasColumns } from '../../../common/utils/sort.util';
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
