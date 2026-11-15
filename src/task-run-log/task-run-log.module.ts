import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TaskRunLogController } from './task-run-log.controller';
import { TaskRunLogQueryService } from './task-run-log-query.service';
import { TaskRunLogService } from './task-run-log.service';
import { TaskRunLog } from './entities/task-run-log.entity';

/**
 * @Global() — the same reasoning as AuditModule: TaskRunLogService.record() is called from six existing
 * schedulers across five other modules (auth, billing-cycle, tariff, sftp, workflow, account-invitation)
 * plus MailModule, and a provider this widely used is a global cross-cutting concern, not something every
 * one of those modules should need to import individually. This module itself is imported exactly once,
 * from AppModule (see the registration line this task's final report asks a teammate to add).
 */
@Global()
@Module({
  imports: [TypeOrmModule.forFeature([TaskRunLog])],
  controllers: [TaskRunLogController],
  providers: [TaskRunLogService, TaskRunLogQueryService],
  exports: [TaskRunLogService, TaskRunLogQueryService],
})
export class TaskRunLogModule {}
