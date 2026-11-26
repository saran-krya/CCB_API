import { ROUTE_SCOPE, RouteScope } from '../common/decorators/route-scope.decorator';
import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ACTION_CODES } from '../common/constants/action-codes.constants';
import { Permission } from '../common/decorators/permission.decorator';
import { TaskRunLogQueryService } from './task-run-log-query.service';
import { TaskRunLogQueryDto } from './dto/task-run-log-query.dto';
import { TaskRunLogListResponse } from './dto/task-run-log-response.dto';

/**
 * Background Jobs / email-run visibility (Phase 5). A PLATFORM permission (PLATFORM_OPERATIONS_VIEW, docs/PLATFORM_RBAC.md): this spans every scheduler and every outbound email in the system, not
 * one module's own data. Read-only by design: there is no route that creates, edits or deletes a run (TaskRunLogService.record() is the
 * only writer, and it is only ever called from inside a scheduler or MailService).
 */
@ApiBearerAuth()
@ApiTags('Background Jobs')
@Permission(ACTION_CODES.PLATFORM_OPERATIONS_VIEW)
@RouteScope(ROUTE_SCOPE.SYSTEM)
@Controller({ path: 'task-run-logs', version: '1' })
export class TaskRunLogController {
  constructor(private readonly taskRunLogs: TaskRunLogQueryService) {}

  @Get()
  @ApiOperation({
    summary:
      'List recent scheduled-job and email-send runs, newest first, with filters (kind, task name, status, date range) and pagination (SUPER_ADMIN only)',
  })
  findAll(@Query() query: TaskRunLogQueryDto): Promise<TaskRunLogListResponse> {
    return this.taskRunLogs.list(query);
  }
}
