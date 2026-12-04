import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PropertyModule } from '../property/property.module';
import { CustomerModule } from '../customer/customer.module';
import { Property } from '../property/entities/property.entity';
import { UnitOccupancyEvent } from './entities/unit-occupancy-event.entity';
import { Unit } from './entities/unit.entity';
import { UnitController } from './unit.controller';
import { UnitOccupancyController } from './unit-occupancy.controller';
import { UnitOccupancyService } from './unit-occupancy.service';
import { UnitService } from './unit.service';

// forwardRef with CustomerModule: CustomerModule already imports UnitModule (a Customer's own unit
// FK needs UnitService.findOneEntity), and UnitService.findOne now calls
// CustomerService.findByUnitId to compose the Owner/Tenant summary directly onto UnitDetailDto (see
// that method's own doc comment) — a genuine mutual dependency, not something to design around.
// `Property` is also registered here (alongside the existing `PropertyModule` import) so
// UnitService can `@InjectRepository(Property)` directly for its own bulk-import "Property" column
// (name-or-code) resolution — a read-only, module-local repository, same pattern CommunityService
// already uses for its own cross-entity Property reads.
// UnitOccupancyService is the one writer of a unit's occupancy (confirmed move-in / move-out); it reads
// customers by raw SQL, so it needs no import of CustomerModule.
@Module({
  imports: [TypeOrmModule.forFeature([Unit, Property, UnitOccupancyEvent]), PropertyModule, forwardRef(() => CustomerModule)],
  controllers: [UnitController, UnitOccupancyController],
  providers: [UnitService, UnitOccupancyService],
  exports: [UnitService, UnitOccupancyService],
})
export class UnitModule {}
