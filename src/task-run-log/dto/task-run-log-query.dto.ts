import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { BasePaginationDto } from '../../common/dto/base-pagination.dto';
import { TaskRunKind, TaskRunStatus } from '../entities/task-run.enums';
import { SortableBy } from '../../common/dto/sortable-by.decorator';

export const TASK_RUN_LOG_SORT_COLUMNS = ['startedAt', 'taskName', 'status', 'durationMs'] as const;
export type TaskRunLogSortColumn = (typeof TASK_RUN_LOG_SORT_COLUMNS)[number];

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Filters of GET /task-run-logs. Every filter is optional and they combine with AND; `search` (inherited
 *  from BasePaginationDto) matches a partial, case-insensitive `taskName`. */
export class TaskRunLogQueryDto extends BasePaginationDto {
  @SortableBy(TASK_RUN_LOG_SORT_COLUMNS, { default: 'startedAt' })
  sortBy?: TaskRunLogSortColumn;

  @ApiPropertyOptional({ enum: TaskRunKind, description: 'Scheduled job run vs outbound email attempt' })
  @IsOptional()
  @IsIn(Object.values(TaskRunKind))
  kind?: TaskRunKind;

  @ApiPropertyOptional({ description: 'Exact stored task name, e.g. "session-retention:sweep" or "email:invitation"' })
  @IsOptional()
  @IsString()
  @MaxLength(150)
  taskName?: string;

  @ApiPropertyOptional({ enum: TaskRunStatus })
  @IsOptional()
  @IsIn(Object.values(TaskRunStatus))
  status?: TaskRunStatus;

  @ApiPropertyOptional({ example: '2026-11-01', description: 'First day included (YYYY-MM-DD, server time zone, matches startedAt)' })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'dateFrom must be a date in YYYY-MM-DD format' })
  dateFrom?: string;

  @ApiPropertyOptional({ example: '2026-11-10', description: 'Last day included (YYYY-MM-DD, server time zone, matches startedAt)' })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'dateTo must be a date in YYYY-MM-DD format' })
  dateTo?: string;
}
