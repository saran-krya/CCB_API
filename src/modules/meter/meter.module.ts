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
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { MeterAssignmentController } from './meter-assignment.controller';
import { MeterAssignmentService } from './meter-assignment.service';
import { MeterController } from './meter.controller';
import { MeterService } from './meter.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([MasterMeter, SubMeter, MeterAssignment, Community, Property, Unit, User, MeterReading]),
    AttributeModule,
    CustomerModule,
    RolePermissionsModule,
  ],
  controllers: [MeterController, MeterAssignmentController],
  providers: [MeterService, MeterAssignmentService],
  exports: [MeterService, MeterAssignmentService],
})
export class MeterModule {}
