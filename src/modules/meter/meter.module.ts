import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AttributeModule } from '../attribute/attribute.module';
import { CustomerModule } from '../customer/customer.module';
import { RolePermissionsModule } from '../role-permissions/role-permissions.module';
import { Community } from '../community/entities/community.entity';
import { Property } from '../property/entities/property.entity';
import { Unit } from '../unit/entities/unit.entity';
import { User } from '../user/entities/user.entity';
import { MasterMeter } from './entities/master-meter.entity';
import { SubMeter } from './entities/sub-meter.entity';
import { MeterAssignment } from './entities/meter-assignment.entity';
import { MeterEvent } from './entities/meter-event.entity';
import { ReadingSourceCoreModule } from '../reading-source/reading-source-core.module';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { LovModule } from '../lov/lov.module';
import { MeterAssignmentController } from './meter-assignment.controller';
import { MeterEventController } from './meter-event.controller';
import { MeterEventService } from './meter-event.service';
import { MeterDuplicateService } from './meter-duplicate.service';
import { MeterMasterDataService } from './meter-master-data.service';
import { MasterMeterSyncHandler, SubMeterSyncHandler } from './meter-sync.handlers';
import { MeterAssignmentService } from './meter-assignment.service';
import { MeterPlacementService } from './meter-placement.service';
import { MeterController } from './meter.controller';
import { MeterService } from './meter.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([MasterMeter, SubMeter, MeterAssignment, MeterEvent, Community, Property, Unit, User, MeterReading]),
    // the re-evaluation engine: verifying a meter event re-evaluates the pending readings it explains
    ReadingSourceCoreModule,
    AttributeModule,
    CustomerModule,
    RolePermissionsModule,
    LovModule,
  ],
  controllers: [MeterController, MeterAssignmentController, MeterEventController],
  providers: [MeterService, MeterAssignmentService, MeterPlacementService, MeterEventService, MeterMasterDataService, MeterDuplicateService, MasterMeterSyncHandler, SubMeterSyncHandler],
  // The two sync handlers are what the integration module's sync engine writes meter master data through; nothing else is exported for it.
  exports: [MeterService, MeterAssignmentService, MeterPlacementService, MeterEventService, MasterMeterSyncHandler, SubMeterSyncHandler, MeterDuplicateService],
})
export class MeterModule {}
