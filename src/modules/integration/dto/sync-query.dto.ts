import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional } from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { SyncRecordAction } from '../entities/sync-record-result.entity';

export class ListSyncExecutionsQueryDto extends BasePaginationDto {}

export class ListSyncRecordResultsQueryDto extends BasePaginationDto {
  @ApiPropertyOptional({ enum: SyncRecordAction })
  @IsOptional()
  action?: SyncRecordAction;
}
