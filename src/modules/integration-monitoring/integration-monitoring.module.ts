import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { IntegrationSource } from '../integration/entities/integration-source.entity';
import { IntegrationModule } from '../integration/integration.module';
import { MeterMasterImportModule } from '../meter-master-import/meter-master-import.module';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { ReadingSourceModule } from '../reading-source/reading-source.module';
import { RolePermissionsModule } from '../role-permissions/role-permissions.module';
import { User } from '../user/entities/user.entity';
import { UserRoleModule } from '../user-role/user-role.module';
import { IntegrationException } from './entities/integration-exception.entity';
import { IntegrationAlertModule } from './integration-alert.module';
import { IntegrationExceptionService } from './integration-exception.service';
import { IntegrationMonitorSchedulerService } from './integration-monitor-scheduler.service';
import { IntegrationMonitorSweepService } from './integration-monitor-sweep.service';
import { IntegrationMonitoringController } from './integration-monitoring.controller';
import { IntegrationMonitoringService } from './integration-monitoring.service';

/**
 * Integration Monitoring — the dashboard (source health, batches), the alerts (state-based sweep every 5 minutes, in-app and e-mail) and the unified exception queue. It sits ABOVE the reading, integration
 * and meter modules and only reads their tables and calls their public services, so nothing depends on it except the alert core (IntegrationAlertModule), which they may use freely.
 */
@Module({
  imports: [
    ConfigModule,
    TypeOrmModule.forFeature([IntegrationException, ReadingSource, IntegrationSource, User]),
    IntegrationAlertModule,
    ReadingSourceModule,
    IntegrationModule,
    MeterMasterImportModule,
    RolePermissionsModule,
    UserRoleModule,
  ],
  controllers: [IntegrationMonitoringController],
  providers: [IntegrationExceptionService, IntegrationMonitorSweepService, IntegrationMonitoringService, IntegrationMonitorSchedulerService],
  exports: [IntegrationExceptionService, IntegrationMonitorSweepService],
})
export class IntegrationMonitoringModule {}
