import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ROLES } from '../common/constants/global';
import { Roles } from '../common/decorators/roles.decorator';
import { TaskRunLogQueryService } from './task-run-log-query.service';
import { TaskRunLogQueryDto } from './dto/task-run-log-query.dto';
import { TaskRunLogListResponse } from './dto/task-run-log-response.dto';

/**
 * Background Jobs / email-run visibility (Phase 5). SUPER_ADMIN only — same gate as AuditLogController:
 * this spans every scheduler and every outbound email in the system, not one module's own data. Read-only
 * by design: there is no route that creates, edits or deletes a run (TaskRunLogService.record() is the
 * only writer, and it is only ever called from inside a scheduler or MailService).
 */
@ApiBearerAuth()
@ApiTags('Background Jobs')
@Roles(ROLES.SUPER_ADMIN)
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
