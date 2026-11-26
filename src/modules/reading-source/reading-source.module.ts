import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MeterModule } from '../meter/meter.module';
import { ReadingIngestionModule } from '../reading-ingestion/reading-ingestion.module';
import { RolePermissionsModule } from '../role-permissions/role-permissions.module';
import { SftpIngestionLog } from '../sftp/entities/sftp-ingestion-log.entity';
import { SftpModule } from '../sftp/sftp.module';
import { ReadingConflictService } from './reading-conflict.service';
import { ReadingFilesService } from './reading-files.service';
import { ReadingIngestController } from './reading-ingest.controller';
import { ReadingOperationsController } from './reading-operations.controller';
import { ReadingPushService } from './reading-push.service';
import { ReadingSourceCoreModule } from './reading-source-core.module';
import { ReadingSourceMonitorService } from './reading-source-monitor.service';
import { ReadingSourceSchedulerService } from './reading-source-scheduler.service';
import { ReadingSourceController } from './reading-source.controller';
import { ReadingSourceService } from './reading-source.service';

/**
 * Meter reading sources — the business side (register, business settings, mapping, run, monitor) and the platform side (connection, credentials) of the registry, told apart by
 * permission (reading-source.controller.ts) — and Meter Reading Operations (the business monitor), plus the public
 * webhook and the scheduler of pulled sources. Streams (MQTT) are NOT run here: they run in the separate worker process.
 */
@Module({
  imports: [ConfigModule, ReadingIngestionModule, ReadingSourceCoreModule, SftpModule, MeterModule, RolePermissionsModule, TypeOrmModule.forFeature([SftpIngestionLog])],
  controllers: [ReadingSourceController, ReadingIngestController, ReadingOperationsController],
  providers: [ReadingSourceService, ReadingSourceMonitorService, ReadingFilesService, ReadingConflictService, ReadingPushService, ReadingSourceSchedulerService],
  exports: [ReadingSourceService, ReadingSourceMonitorService],
})
export class ReadingSourceModule {}
